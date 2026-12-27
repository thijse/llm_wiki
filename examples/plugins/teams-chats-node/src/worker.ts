import { definePlugin, startPluginWorker, type PluginRunContext } from "@/plugin-sdk"
import {
  buildChatSourceRecords,
  isRecord,
  parseTeamsChatsArray,
  readTeamsChatsFromFolder,
} from "../../shared/teams-base"

async function syncTeamsChats(ctx: PluginRunContext) {
  const exportFolder = typeof ctx.config.exportFolder === "string" ? ctx.config.exportFolder.trim() : ""
  const fixtureChats = Array.isArray(ctx.input.fixtureChats) ? ctx.input.fixtureChats : null
  if (!exportFolder && !fixtureChats) {
    throw new Error("Choose a Teams export folder in Settings -> Activity -> Teams Chats Connector first.")
  }

  const chats = fixtureChats
    ? parseTeamsChatsArray(fixtureChats)
    : await readTeamsChatsFromFolder(exportFolder)

  const selfName = typeof ctx.config.selfName === "string" ? ctx.config.selfName.trim() : ""
  const digestMaxMessages = typeof ctx.config.digestMaxMessages === "number"
    ? Math.max(0, Math.min(20, Math.floor(ctx.config.digestMaxMessages)))
    : 2
  const dataClass =
    ctx.config.dataClass === "public" || ctx.config.dataClass === "restricted"
      ? ctx.config.dataClass
      : "internal"

  const records = await buildChatSourceRecords(chats, {
    selfName,
    digestMaxMessages,
    dataClass,
  })

  if (ctx.dryRun) {
    return {
      summary: `Preview: ${chats.length} conversation(s) grouped into ${records.length} weekly source file(s)`,
      stats: { conversations: chats.length, sourceFiles: records.length },
    }
  }

  let accepted = 0
  let unchanged = 0
  if (records.length > 0) {
    const submitRes = await ctx.sources.submit({
      records,
      checkpoint: `chats:${chats.length}:${records.length}`,
      listingMode: "cursor",
    })
    const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
    accepted = receipts.filter((r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project")).length
    unchanged = receipts.filter((r) => isRecord(r) && r.status === "unchanged").length
  }

  await ctx.state.write({
    lastConversations: chats.length,
    lastSourceFiles: records.length,
    syncedAt: new Date().toISOString(),
  })

  return {
    summary: chats.length === 0
      ? "No Teams chat files found in export folder"
      : `Synced ${chats.length} conversation(s): ${accepted} new/updated source(s), ${unchanged} unchanged`,
    stats: {
      conversations: chats.length,
      sourcesAccepted: accepted,
      sourcesUnchanged: unchanged,
    },
  }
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
