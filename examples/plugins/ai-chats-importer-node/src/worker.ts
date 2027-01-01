import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  PluginConfigurationError,
  contentVersionHex,
  definePlugin,
  readCommonConnectorConfig,
  slugify,
  startPluginWorker,
  submitConnectorBatch,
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
  /** When the conversation started (ISO time), when the export says so. */
  startedIso?: string
  turns: ChatTurn[]
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/**
 * The short text triage judges an AI chat by: the title, the start day and hour as a hint of work or
 * private time, and your questions (the assistant's answers are left out), at most 2,000 characters.
 */
function aiChatTriageText(conv: ParsedAiConversation): string {
  const lines = [`Title: ${conv.title}`]
  const started = conv.startedIso ? new Date(conv.startedIso) : null
  if (started && !Number.isNaN(started.getTime())) {
    lines.push(`Started: ${WEEKDAYS[started.getUTCDay()]} ${conv.startedIso?.slice(0, 16).replace("T", " ")} UTC`)
  }
  let used = lines.join("\n").length
  for (const turn of conv.turns.filter((t) => t.role === "user")) {
    const line = `Question: ${turn.text.replace(/\s+/g, " ").trim()}`
    if (used + line.length + 1 > 2_000) {
      const room = 2_000 - used - 4
      if (room > 20) lines.push(`${line.slice(0, room).trimEnd()}...`)
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  return lines.join("\n")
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
    let startedIso: string | undefined
    if (typeof item.create_time === "number" && item.create_time > 0) {
      startedIso = new Date(item.create_time * 1_000).toISOString()
      dateOnly = startedIso.slice(0, 10)
    } else if (typeof item.created_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(item.created_at)) {
      dateOnly = item.created_at.slice(0, 10)
      if (/T\d{2}:\d{2}/.test(item.created_at)) startedIso = item.created_at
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
      out.push({ id, title, dateOnly, startedIso, turns })
    }
  }
  return out
}

async function syncAiChats(ctx: PluginRunContext) {
  const common = readCommonConnectorConfig(ctx, ["exportFolder", "sourceFolder"])
  const exportFolder = common.sourceFolder
  const fixtureConversations = Array.isArray(ctx.input.fixtureConversations) ? ctx.input.fixtureConversations : null
  if (!exportFolder && !fixtureConversations) {
    throw new PluginConfigurationError(
      "Choose an AI chat export folder in Settings, Activity, AI Chat Exports Connector first.",
    )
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
  const kept = conversations.filter((c) => c.turns.filter((t) => t.role === "user").length >= minTurns)

  const records: PluginSourceRecord[] = []
  const triageTextById = new Map<string, string>()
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
      `data_class: ${common.dataClass}`,
      "tags: [ai-chat]",
      "---",
      "",
      `# ${conv.title}`,
      "",
    ]
    for (const turn of conv.turns) {
      lines.push(`## ${turn.role === "user" ? "User" : "Assistant"}`, "", turn.text, "")
    }
    const id = `ai-chat:${conv.dateOnly}:${hash}`
    // Triage judges the chat by what you asked; the assistant's answers say little about relevance.
    triageTextById.set(id, aiChatTriageText(conv))
    records.push({
      id,
      title: conv.title,
      date: conv.dateOnly,
      relativePath: `ai-chats/ai-chat-${conv.dateOnly}-${slug}-${hash}.md`,
      dataClass: common.dataClass,
      tags: ["ai-chat"],
      content: `${lines.join("\n").trimEnd()}\n`,
    })
  }

  let kept2 = records
  if (records.length > 0 && !ctx.dryRun) {
    // An AI chat's value is hard to judge from the questions, so triage only asks work or personal;
    // every work conversation is kept.
    const triage = await ctx.sources.triage({
      useAi: common.useAiTriage,
      promptId: "triage",
      mode: "scope-only",
      candidates: records.map((r) => ({
        id: r.id,
        title: r.title,
        content: r.content,
        triageText: triageTextById.get(r.id),
        date: r.date,
        relativePath: r.relativePath,
        dataClass: r.dataClass,
        tags: r.tags,
        messageCount: Number(/^questions: (\d+)$/m.exec(r.content)?.[1] ?? 1),
      })),
    })
    const byId = new Map(triage.decisions.map((d) => [d.id, d]))
    kept2 = records.flatMap((r) => {
      const dec = byId.get(r.id)
      if (!dec) return [r]
      // "low" items were added to the weekly triage digest by the host.
      if (dec.action !== "high") return []
      return [{ ...r, content: dec.inShortBlock ? `${dec.inShortBlock}\n\n${dec.redactedContent}` : dec.redactedContent }]
    })
  }

  return submitConnectorBatch(ctx, {
    records: kept2,
    checkpoint: `ai-chats:${records.length}`,
    listingMode: "cursor",
    itemLabel: "conversation",
    extraStats: { conversations: records.length },
    nextState: {
      lastImported: records.length,
      syncedAt: new Date().toISOString(),
    },
  })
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
