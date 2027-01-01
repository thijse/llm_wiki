import {
  PluginConfigurationError,
  definePlugin,
  readCommonConnectorConfig,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
} from "@/plugin-sdk"
import {
  applyTeamsRules,
  buildChatSourceRecords,
  mergeConversation,
  type ChatTriageInfo,
  parseTeamsChatsArray,
  processSharedFiles,
  selectTouchedWeeks,
  readTeamsChatsFromFolder,
  readTeamsPeopleFromFolder,
  type TeamsConversation,
} from "../../shared/teams-base"
import { readTeamsChatsViaMcp } from "../../shared/teams-mcp-client"

async function syncTeamsChats(ctx: PluginRunContext) {
  const common = readCommonConnectorConfig(ctx, ["exportFolder", "sourceFolder"])
  const exportFolder = common.sourceFolder
  const sourceMode = typeof ctx.config.sourceMode === "string" ? ctx.config.sourceMode : "auto"
  const fixtureChats = Array.isArray(ctx.input.fixtureChats) ? ctx.input.fixtureChats : null
  const mcpServerScript = typeof ctx.input.mcpServerScript === "string" ? ctx.input.mcpServerScript : undefined

  const sharedFolders = typeof ctx.config.sharedFilesFolder === "string" && ctx.config.sharedFilesFolder.trim()
    ? [ctx.config.sharedFilesFolder.trim()]
    : []
  const sharedFiles = ctx.dryRun || ctx.config.processSharedFiles === false
    ? undefined
    : {
        localFolders: sharedFolders,
        process: (att: { name: string; base64?: string; textContent?: string; mimeType?: string }) =>
          ctx.attachments.process({ ...att, dataClass: common.dataClass }),
      }

  const prevState = await ctx.state.read()
  const sinceIso = typeof prevState.lastMessageUtc === "string" && prevState.lastMessageUtc
    ? prevState.lastMessageUtc
    : new Date(Date.now() - common.lookbackDays * 86_400_000).toISOString()

  let chats: TeamsConversation[] = []
  let detectedSelfName = ""
  const noFetch = ctx.command === "re-render" || ctx.input.noFetch === true

  if (noFetch) {
    const staged = await ctx.staging.list<TeamsConversation>()
    chats = staged.map((s) => s.data)
  } else if (fixtureChats) {
    chats = parseTeamsChatsArray(fixtureChats)
    if (sharedFiles) chats = await processSharedFiles(chats, sharedFiles)
  } else if (sourceMode === "export-folder" || (sourceMode !== "msteams-mcp" && exportFolder)) {
    if (!exportFolder) {
      throw new PluginConfigurationError(
        "Choose a Teams export folder in Settings, Activity, Teams Chats Connector first.",
      )
    }
    chats = await readTeamsChatsFromFolder(exportFolder)
    if (sharedFiles) {
      chats = await processSharedFiles(chats, { ...sharedFiles, localFolders: [...sharedFiles.localFolders, exportFolder] })
    }
  } else {
    const live = await readTeamsChatsViaMcp({
      mcpServerScript,
      sinceIso,
      pluginDisplayName: "Teams Chats Connector",
      signal: ctx.signal,
      sharedFiles,
    })
    chats = live.chats
    detectedSelfName = live.detectedSelfName
  }

  const configuredSelf = typeof ctx.config.selfName === "string" ? ctx.config.selfName.trim() : ""
  const selfName = configuredSelf || detectedSelfName
  const digestMaxMessages = typeof ctx.config.digestMaxMessages === "number"
    ? Math.max(0, Math.min(20, Math.floor(ctx.config.digestMaxMessages)))
    : 2

  let renderChats = chats
  if (!noFetch) {
    // Fetches only return recent messages; weekly files must be rebuilt from everything cached.
    const staged = await ctx.staging.list<TeamsConversation>()
    const cachedById = new Map(staged.map((s) => [s.id, s.data]))
    const merged = chats.map((chat) => mergeConversation(cachedById.get(chat.id), chat))
    const mergedIds = new Set(merged.map((c) => c.id))
    const allChats = [...merged, ...staged.filter((s) => !mergedIds.has(s.id)).map((s) => s.data)]
    renderChats = selectTouchedWeeks(allChats, chats)
    if (!ctx.dryRun) {
      for (const chat of merged) {
        await ctx.staging.write({
          id: chat.id,
          messageCount: chat.messages.length,
          latestIso: chat.messages[chat.messages.length - 1]?.createdUtc,
          data: chat,
        })
      }
    }
  }

  // Triage, step 1: rules without a model. System chats and call logs are removed, shared passwords and codes
  // are masked, and weeks of only small talk are left out below.
  const ruled = applyTeamsRules(renderChats)
  if (ruled.removedMessages > 0 || ruled.skippedChats > 0) {
    ctx.log(`Rules left out ${ruled.skippedChats} system or empty chat(s) and ${ruled.removedMessages} call-log message(s)`)
  }
  // Job titles from the export folder's people file, when there is one, help the model judge who said what.
  const roles = new Map<string, string>()
  if (exportFolder && common.useAiTriage) {
    for (const p of await readTeamsPeopleFromFolder(exportFolder).catch(() => {
      // No readable people file: the triage text lists names without roles.
      return []
    })) {
      if (p.jobTitle) roles.set(p.displayName.toLowerCase(), p.jobTitle)
    }
  }
  const triageInfo = new Map<string, ChatTriageInfo>()
  const skipTrivial = ctx.config.skipTrivialWeeks !== false
  const rawRecords = (
    await buildChatSourceRecords(ruled.chats, {
      selfName,
      digestMaxMessages,
      dataClass: common.dataClass,
      roles,
      triageInfo,
    })
  ).filter((r) => !(skipTrivial && triageInfo.get(r.id)?.trivial))

  // Triage, step 2: the host, with this plugin's prompt. The plugin's own digests are already short, so they skip it.
  const toTriage = rawRecords.filter((r) => triageInfo.has(r.id))
  const triageRes = toTriage.length === 0 || ctx.dryRun
    ? { decisions: [] }
    : await ctx.sources.triage({
        useAi: common.useAiTriage,
        promptId: "triage",
        candidates: toTriage.map((r) => ({
          id: r.id,
          title: r.title,
          content: r.content,
          triageText: triageInfo.get(r.id)?.triageText,
          group: triageInfo.get(r.id)?.group,
          digestLine: triageInfo.get(r.id)?.digestLine,
          messageCount: triageInfo.get(r.id)?.messageCount,
          attachmentCount: triageInfo.get(r.id)?.attachmentCount,
          date: r.date,
          relativePath: r.relativePath,
          dataClass: r.dataClass,
          tags: r.tags,
          people: r.people,
          projects: r.projects,
        })),
      })
  const decisionById = new Map(triageRes.decisions.map((d) => [d.id, d]))
  const records = rawRecords.flatMap((rec) => {
    const dec = decisionById.get(rec.id)
    if (!dec) return [rec]
    // "low" items were added to the weekly triage digest by the host.
    if (dec.action === "skip" || dec.action === "inbox" || dec.action === "low") return []
    const content = dec.inShortBlock
      ? `${dec.inShortBlock}\n\n${dec.redactedContent}`
      : dec.redactedContent
    return [{ ...rec, content }]
  })

  let latestUtc = sinceIso
  for (const c of chats) {
    for (const m of c.messages) {
      if (m.createdUtc > latestUtc) latestUtc = m.createdUtc
    }
  }

  return submitConnectorBatch(ctx, {
    records,
    checkpoint: `chats:${chats.length}:${records.length}`,
    listingMode: "cursor",
    itemLabel: "conversation",
    totalSourceItems: chats.length,
    extraStats: { conversations: chats.length },
    nextState: {
      lastConversations: chats.length,
      lastSourceFiles: records.length,
      ...(chats.length > 0 ? { lastMessageUtc: latestUtc } : {}),
      syncedAt: new Date().toISOString(),
    },
  })
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncTeamsChats,
      "re-render": syncTeamsChats,
      preview: syncTeamsChats,
    },
  }),
)
