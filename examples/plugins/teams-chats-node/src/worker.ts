import {
  PluginConfigurationError,
  definePlugin,
  readCommonConnectorConfig,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
} from "@/plugin-sdk"
import {
  buildChatSourceRecords,
  parseTeamsChatsArray,
  readTeamsChatsFromFolder,
  type TeamsConversation,
} from "../../shared/teams-base"
import { readTeamsChatsViaMcp } from "../../shared/teams-mcp-client"

async function syncTeamsChats(ctx: PluginRunContext) {
  const common = readCommonConnectorConfig(ctx, ["exportFolder", "sourceFolder"])
  const exportFolder = common.sourceFolder
  const sourceMode = typeof ctx.config.sourceMode === "string" ? ctx.config.sourceMode : "auto"
  const fixtureChats = Array.isArray(ctx.input.fixtureChats) ? ctx.input.fixtureChats : null
  const mcpServerScript = typeof ctx.input.mcpServerScript === "string" ? ctx.input.mcpServerScript : undefined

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
  } else if (sourceMode === "export-folder") {
    if (!exportFolder) {
      throw new PluginConfigurationError(
        "Choose a Teams export folder in Settings, Activity, Teams Chats Connector first.",
      )
    }
    chats = await readTeamsChatsFromFolder(exportFolder)
  } else if (sourceMode === "msteams-mcp") {
    const live = await readTeamsChatsViaMcp({
      mcpServerScript,
      sinceIso,
      pluginDisplayName: "Teams Chats Connector",
      signal: ctx.signal,
    })
    chats = live.chats
    detectedSelfName = live.detectedSelfName
  } else if (exportFolder) {
    chats = await readTeamsChatsFromFolder(exportFolder)
  } else {
    const live = await readTeamsChatsViaMcp({
      mcpServerScript,
      sinceIso,
      pluginDisplayName: "Teams Chats Connector",
      signal: ctx.signal,
    })
    chats = live.chats
    detectedSelfName = live.detectedSelfName
  }

  const configuredSelf = typeof ctx.config.selfName === "string" ? ctx.config.selfName.trim() : ""
  const selfName = configuredSelf || detectedSelfName
  const digestMaxMessages = typeof ctx.config.digestMaxMessages === "number"
    ? Math.max(0, Math.min(20, Math.floor(ctx.config.digestMaxMessages)))
    : 2

  if (!noFetch && !ctx.dryRun) {
    for (const chat of chats) {
      await ctx.staging.write({
        id: chat.id,
        messageCount: chat.messages.length,
        latestIso: chat.messages[chat.messages.length - 1]?.createdUtc,
        data: chat,
      })
    }
  }

  const rawRecords = await buildChatSourceRecords(chats, {
    selfName,
    digestMaxMessages,
    dataClass: common.dataClass,
  })

  const triageRes = await ctx.sources.triage({
    useAi: common.useAiTriage,
    candidates: rawRecords.map((r) => ({
      id: r.id,
      title: r.title,
      content: r.content,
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
    if (dec.action === "skip" || dec.action === "inbox") return []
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
