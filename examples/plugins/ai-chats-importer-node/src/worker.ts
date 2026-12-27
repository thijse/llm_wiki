import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  contentVersionHex,
  definePlugin,
  slugify,
  startPluginWorker,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

interface ChatTurn {
  role: "user" | "assistant"
  text: string
}

interface ParsedAiConversation {
  id: string
  title: string
  dateOnly: string
  turns: ChatTurn[]
}

function extractChatGptMappingTurns(mapping: Record<string, unknown>): ChatTurn[] {
  const nodes: Array<{ createTime: number; role: "user" | "assistant"; text: string }> = []
  for (const nodeVal of Object.values(mapping)) {
    if (!isRecord(nodeVal) || !isRecord(nodeVal.message)) continue
    const msg = nodeVal.message
    const roleRaw = isRecord(msg.author) ? msg.author.role : undefined
    if (roleRaw !== "user" && roleRaw !== "assistant") continue
    let text = ""
    if (isRecord(msg.content) && Array.isArray(msg.content.parts)) {
      text = msg.content.parts
        .filter((p): p is string => typeof p === "string")
        .join("\n")
        .trim()
    } else if (typeof msg.text === "string") {
      text = msg.text.trim()
    }
    if (!text) continue
    const createTime = typeof msg.create_time === "number" ? msg.create_time : 0
    nodes.push({ createTime, role: roleRaw, text })
  }
  return nodes
    .sort((a, b) => a.createTime - b.createTime)
    .map(({ role, text }) => ({ role, text }))
}

function parseConversationsJson(raw: unknown): ParsedAiConversation[] {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.conversations) ? raw.conversations : []
  const out: ParsedAiConversation[] = []

  for (const item of list) {
    if (!isRecord(item)) continue
    const id = typeof item.id === "string"
      ? item.id
      : typeof item.uuid === "string"
        ? item.uuid
        : ""
    if (!id) continue
    const title = typeof item.title === "string" && item.title.trim()
      ? item.title.trim()
      : typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : "AI Conversation"

    let dateOnly = "2026-01-01"
    if (typeof item.create_time === "number" && item.create_time > 0) {
      dateOnly = new Date(item.create_time * 1_000).toISOString().slice(0, 10)
    } else if (typeof item.created_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(item.created_at)) {
      dateOnly = item.created_at.slice(0, 10)
    }

    let turns: ChatTurn[] = []
    if (isRecord(item.mapping)) {
      turns = extractChatGptMappingTurns(item.mapping)
    } else if (Array.isArray(item.chat_messages) || Array.isArray(item.messages)) {
      const msgs = (Array.isArray(item.chat_messages) ? item.chat_messages : item.messages) as unknown[]
      for (const m of msgs) {
        if (!isRecord(m)) continue
        const sender = m.sender ?? m.role
        const role: "user" | "assistant" | null =
          sender === "human" || sender === "user"
            ? "user"
            : sender === "assistant"
              ? "assistant"
              : null
        const text = typeof m.text === "string"
          ? m.text.trim()
          : typeof m.content === "string"
            ? m.content.trim()
            : ""
        if (role && text) turns.push({ role, text })
      }
    }

    if (turns.length > 0) {
      out.push({ id, title, dateOnly, turns })
    }
  }
  return out
}

async function syncAiChats(ctx: PluginRunContext) {
  const exportFolder = typeof ctx.config.exportFolder === "string" ? ctx.config.exportFolder.trim() : ""
  const fixtureConversations = Array.isArray(ctx.input.fixtureConversations) ? ctx.input.fixtureConversations : null
  if (!exportFolder && !fixtureConversations) {
    throw new Error("Choose an AI chat export folder in Settings -> Activity -> AI Chat Exports Connector first.")
  }

  let conversations: ParsedAiConversation[] = []
  if (fixtureConversations) {
    conversations = parseConversationsJson(fixtureConversations)
  } else {
    const entries = await fs.readdir(exportFolder, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue
      const text = await fs.readFile(path.join(exportFolder, entry.name), "utf8").catch(() => null)
      if (!text) continue
      const parsed: unknown = JSON.parse(text)
      conversations.push(...parseConversationsJson(parsed))
    }
  }

  const minTurns = typeof ctx.config.minTurns === "number" ? Math.max(1, Math.floor(ctx.config.minTurns)) : 1
  const dataClass =
    ctx.config.dataClass === "public" || ctx.config.dataClass === "restricted"
      ? ctx.config.dataClass
      : "internal"

  const kept = conversations.filter((c) => c.turns.filter((t) => t.role === "user").length >= minTurns)
  if (ctx.dryRun) {
    return {
      summary: `Preview: ${kept.length} AI conversation(s) ready to import`,
      stats: { conversations: kept.length },
    }
  }

  const records: PluginSourceRecord[] = []
  for (const conv of kept) {
    const hash = (await contentVersionHex(conv.id)).slice(0, 6)
    const slug = slugify(conv.title)
    const userCount = conv.turns.filter((t) => t.role === "user").length
    const lines: string[] = [
      "---",
      "type: ai-chat",
      "connector: ai-chats",
      `title: "${conv.title.replace(/"/g, '\\"')}"`,
      `date: ${conv.dateOnly}`,
      `questions: ${userCount}`,
      `data_class: ${dataClass}`,
      "tags: [ai-chat]",
      "---",
      "",
      `# ${conv.title}`,
      "",
    ]
    for (const turn of conv.turns) {
      lines.push(`## ${turn.role === "user" ? "User" : "Assistant"}`, "", turn.text, "")
    }
    records.push({
      id: `ai-chat:${conv.dateOnly}:${hash}`,
      title: conv.title,
      date: conv.dateOnly,
      relativePath: `ai-chats/ai-chat-${conv.dateOnly}-${slug}-${hash}.md`,
      dataClass,
      tags: ["ai-chat"],
      content: `${lines.join("\n").trimEnd()}\n`,
    })
  }

  let accepted = 0
  let unchanged = 0
  if (records.length > 0) {
    const submitRes = await ctx.sources.submit({
      records,
      checkpoint: `ai-chats:${records.length}`,
      listingMode: "cursor",
    })
    const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
    accepted = receipts.filter((r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project")).length
    unchanged = receipts.filter((r) => isRecord(r) && r.status === "unchanged").length
  }

  await ctx.state.write({
    lastImported: records.length,
    syncedAt: new Date().toISOString(),
  })

  return {
    summary: records.length === 0
      ? "No matching AI chat exports found"
      : `Imported ${records.length} conversation(s): ${accepted} new/updated, ${unchanged} unchanged`,
    stats: {
      conversations: records.length,
      sourcesAccepted: accepted,
      sourcesUnchanged: unchanged,
    },
  }
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncAiChats,
      preview: syncAiChats,
    },
  }),
)
