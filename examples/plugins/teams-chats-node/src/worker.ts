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

  if (fixtureChats) {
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

  const records = await buildChatSourceRecords(chats, {
    selfName,
    digestMaxMessages,
    dataClass: common.dataClass,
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
      preview: syncTeamsChats,
    },
  }),
)
