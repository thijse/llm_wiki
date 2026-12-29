import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { PluginConfigurationError } from "@/plugin-sdk"
import {
  isRecord,
  normalizeDisplayName,
  parseTeamsChatsArray,
  parseTeamsPeopleArray,
  processSharedFiles,
  type SharedFileSources,
  type TeamsChatMessage,
  type TeamsConversation,
  type TeamsPersonProfile,
} from "./teams-base"

const READ_ONLY_TOOL_PREFIXES = [
  "teams_status",
  "teams_list_",
  "teams_get_",
  "teams_find_",
  "teams_search_",
  "teams_read_",
] as const

function isAllowedReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOL_PREFIXES.some((p) => name === p || name.startsWith(p))
}

export interface TeamsMcpOptions {
  /** When set, shared files of fresh messages are turned into text before the session closes. */
  sharedFiles?: Omit<SharedFileSources, "download">
  /** Optional path to a custom Node MCP server script (used by automated tests). */
  mcpServerScript?: string
  /** Earliest timestamp ISO string to include. */
  sinceIso?: string
  /**Plugin display name for setup guidance messages. */
  pluginDisplayName: string
  signal?: AbortSignal
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

export class ReadOnlyMcpStdioClient {
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private buffer = ""
  private availableTools = new Set<string>()

  async connect(options: { mcpServerScript?: string; pluginDisplayName: string }): Promise<void> {
    const child = options.mcpServerScript
      ? spawn(process.execPath, [options.mcpServerScript], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      : process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", "npx --prefer-offline -y msteams-mcp@0.30.2"], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn("npx", ["--prefer-offline", "-y", "msteams-mcp@0.30.2"], {
            stdio: ["pipe", "pipe", "pipe"],
          })

    this.proc = child
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let idx = this.buffer.indexOf("\n")
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line) this.handleLine(line)
        idx = this.buffer.indexOf("\n")
      }
    })

    child.on("error", (err) => {
      for (const [, p] of this.pending) p.reject(err)
      this.pending.clear()
    })

    child.on("exit", (code) => {
      const err = new Error(`MCP server exited (code ${code ?? "null"})`)
      for (const [, p] of this.pending) p.reject(err)
      this.pending.clear()
    })

    try {
      await this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "llm-wiki-teams-connector", version: "0.1.0" },
      }, 20_000)
      this.notify("notifications/initialized", {})
      const listRes = await this.request("tools/list", {}, 15_000)
      if (isRecord(listRes) && Array.isArray(listRes.tools)) {
        for (const t of listRes.tools) {
          if (isRecord(t) && typeof t.name === "string") {
            this.availableTools.add(t.name)
          }
        }
      }
    } catch {
      await this.close()
      throw new PluginConfigurationError(
        `Sign in to Microsoft Teams (run npx -y msteams-mcp@0.30.2 --login in a terminal) or choose a Teams export folder in Settings, Activity, ${options.pluginDisplayName}.`,
      )
    }
  }

  hasTool(name: string): boolean {
    return this.availableTools.has(name)
  }

  listReadOnlyTools(): string[] {
    return Array.from(this.availableTools).filter(isAllowedReadOnlyTool)
  }

  async callReadOnlyTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!isAllowedReadOnlyTool(name)) {
      throw new Error(`Refusing non-read-only MCP tool "${name}"`)
    }
    const res = await this.request("tools/call", { name, arguments: args }, 30_000)
    if (!isRecord(res)) return res
    if (res.isError === true) {
      const text = extractTextContent(res.content)
      throw new Error(text || `MCP tool ${name} returned an error`)
    }
    return res
  }

  async close(): Promise<void> {
    const proc = this.proc
    this.proc = null
    if (!proc) return
    try {
      proc.stdin.end()
      proc.kill()
    } catch {
      // Ignore shutdown errors.
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.proc) return Promise.reject(new Error("MCP client is not connected"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  private handleLine(line: string): void {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(msg) || typeof msg.id !== "number") return
    const pending = this.pending.get(msg.id)
    if (!pending) return
    this.pending.delete(msg.id)
    if (isRecord(msg.error)) {
      pending.reject(new Error(typeof msg.error.message === "string" ? msg.error.message : "MCP error"))
      return
    }
    pending.resolve(msg.result)
  }
}

function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : ""
  return content
    .filter((c): c is Record<string, unknown> => isRecord(c) && c.type === "text" && typeof c.text === "string")
    .map((c) => String(c.text))
    .join("\n")
    .trim()
}

function extractImageContent(content: unknown): { base64: string; ext: string } | null {
  if (!Array.isArray(content)) return null
  for (const item of content) {
    if (isRecord(item) && item.type === "image" && typeof item.data === "string" && item.data.trim()) {
      const mime = typeof item.mimeType === "string" ? item.mimeType.toLowerCase() : "image/jpeg"
      const ext = mime.includes("png") ? ".png" : mime.includes("webp") ? ".webp" : ".jpg"
      return { base64: item.data.trim(), ext }
    }
  }
  return null
}

function tryParseJsonFromToolResult(res: unknown): unknown {
  if (!isRecord(res)) return null
  const text = extractTextContent(res.content)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function ensureSignedIn(client: ReadOnlyMcpStdioClient, pluginDisplayName: string): Promise<string> {
  if (!client.hasTool("teams_status")) return ""
  const statusRes = await client.callReadOnlyTool("teams_status").catch(() => null)
  const parsed = tryParseJsonFromToolResult(statusRes)
  const rawText = typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? "")
  if (
    /not\s+(logged|signed)\s+in|unauthenticated|expired|login\s+required/i.test(rawText) ||
    (isRecord(parsed) && (parsed.authenticated === false || parsed.loggedIn === false))
  ) {
    throw new PluginConfigurationError(
      `Microsoft Teams session is not signed in. Run npx -y msteams-mcp@0.30.2 --login in a terminal, or choose a Teams export folder in Settings, Activity, ${pluginDisplayName}.`,
    )
  }
  if (isRecord(parsed)) {
    const user = isRecord(parsed.user) ? parsed.user : parsed
    if (typeof user.displayName === "string") return normalizeDisplayName(user.displayName)
    if (typeof user.name === "string") return normalizeDisplayName(user.name)
  }
  return ""
}

export async function readTeamsChatsViaMcp(
  options: TeamsMcpOptions,
): Promise<{ chats: TeamsConversation[]; detectedSelfName: string }> {
  const client = new ReadOnlyMcpStdioClient()
  await client.connect(options)
  try {
    const detectedSelfName = await ensureSignedIn(client, options.pluginDisplayName)
    if (!client.hasTool("teams_list_chats")) {
      return { chats: [], detectedSelfName }
    }

    const listRes = await client.callReadOnlyTool("teams_list_chats", { limit: 50 })
    const parsedList = tryParseJsonFromToolResult(listRes)
    const rawChats = Array.isArray(parsedList)
      ? parsedList
      : isRecord(parsedList) && Array.isArray(parsedList.chats)
        ? parsedList.chats
        : isRecord(parsedList) && Array.isArray(parsedList.value)
          ? parsedList.value
          : []

    // If list_chats already includes messages, parse directly; otherwise fetch messages per chat.
    const withInlineMessages = parseTeamsChatsArray(rawChats)
    if (withInlineMessages.length > 0) {
      return {
        chats: filterChatsSince(withInlineMessages, options.sinceIso),
        detectedSelfName,
      }
    }

    const msgTool = client.hasTool("teams_get_chat_messages")
      ? "teams_get_chat_messages"
      : client.hasTool("teams_get_messages")
        ? "teams_get_messages"
        : client.hasTool("teams_get_thread")
          ? "teams_get_thread"
          : ""

    const chats: TeamsConversation[] = []
    for (const raw of rawChats) {
      if (options.signal?.aborted) break
      if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) continue
      if (raw.id.startsWith("48:")) continue
      if (!msgTool) continue

      const msgRes = await client
        .callReadOnlyTool(msgTool, { chatId: raw.id, id: raw.id, limit: 100 })
        .catch(() => null)
      const parsedMsgs = tryParseJsonFromToolResult(msgRes)
      const msgArr = Array.isArray(parsedMsgs)
        ? parsedMsgs
        : isRecord(parsedMsgs) && Array.isArray(parsedMsgs.messages)
          ? parsedMsgs.messages
          : isRecord(parsedMsgs) && Array.isArray(parsedMsgs.value)
            ? parsedMsgs.value
            : []

      const hydrated = parseTeamsChatsArray([{ ...raw, messages: msgArr }])
      chats.push(...hydrated)
    }

    // Calendar meeting chats (when the MCP server exposes teams_get_meetings).
    if (client.hasTool("teams_get_meetings") && msgTool && !options.signal?.aborted) {
      const meetRes = await client
        .callReadOnlyTool("teams_get_meetings", { since: options.sinceIso })
        .catch(() => null)
      const parsedMeets = tryParseJsonFromToolResult(meetRes)
      const meetArr = Array.isArray(parsedMeets)
        ? parsedMeets
        : isRecord(parsedMeets) && Array.isArray(parsedMeets.meetings)
          ? parsedMeets.meetings
          : isRecord(parsedMeets) && Array.isArray(parsedMeets.value)
            ? parsedMeets.value
            : []
      const seenChatIds = new Set(chats.map((c) => c.id))
      for (const m of meetArr) {
        if (options.signal?.aborted) break
        if (!isRecord(m)) continue
        const chatId = typeof m.chatId === "string" ? m.chatId : typeof m.id === "string" ? m.id : ""
        if (!chatId || chatId.startsWith("48:") || seenChatIds.has(chatId)) continue
        seenChatIds.add(chatId)
        const msgRes = await client
          .callReadOnlyTool(msgTool, { chatId, id: chatId, limit: 100 })
          .catch(() => null)
        const parsedMsgs = tryParseJsonFromToolResult(msgRes)
        const msgArr = Array.isArray(parsedMsgs)
          ? parsedMsgs
          : isRecord(parsedMsgs) && Array.isArray(parsedMsgs.messages)
            ? parsedMsgs.messages
            : []
        const topic = typeof m.subject === "string" ? m.subject : typeof m.topic === "string" ? m.topic : "Meeting Chat"
        chats.push(...parseTeamsChatsArray([{ id: chatId, chatType: "meeting", topic, messages: msgArr }]))
      }
    }

    // Teams channels (when teams_list_teams + teams_list_channels + teams_get_channel_messages exist).
    if (
      client.hasTool("teams_list_teams") &&
      client.hasTool("teams_list_channels") &&
      client.hasTool("teams_get_channel_messages") &&
      !options.signal?.aborted
    ) {
      const teamsRes = await client.callReadOnlyTool("teams_list_teams", {}).catch(() => null)
      const parsedTeams = tryParseJsonFromToolResult(teamsRes)
      const teamArr = Array.isArray(parsedTeams)
        ? parsedTeams
        : isRecord(parsedTeams) && Array.isArray(parsedTeams.teams)
          ? parsedTeams.teams
          : isRecord(parsedTeams) && Array.isArray(parsedTeams.value)
            ? parsedTeams.value
            : []
      for (const team of teamArr) {
        if (options.signal?.aborted) break
        if (!isRecord(team) || typeof team.id !== "string") continue
        const teamName = typeof team.displayName === "string" ? team.displayName : team.id
        const chRes = await client
          .callReadOnlyTool("teams_list_channels", { teamId: team.id })
          .catch(() => null)
        const parsedCh = tryParseJsonFromToolResult(chRes)
        const chArr = Array.isArray(parsedCh)
          ? parsedCh
          : isRecord(parsedCh) && Array.isArray(parsedCh.channels)
            ? parsedCh.channels
            : []
        for (const ch of chArr) {
          if (options.signal?.aborted) break
          if (!isRecord(ch) || typeof ch.id !== "string") continue
          const chName = typeof ch.displayName === "string" ? ch.displayName : ch.id
          const msgRes = await client
            .callReadOnlyTool("teams_get_channel_messages", { teamId: team.id, channelId: ch.id, limit: 80 })
            .catch(() => null)
          const parsedMsgs = tryParseJsonFromToolResult(msgRes)
          const msgArr = Array.isArray(parsedMsgs)
            ? parsedMsgs
            : isRecord(parsedMsgs) && Array.isArray(parsedMsgs.messages)
              ? parsedMsgs.messages
              : []
          chats.push(
            ...parseTeamsChatsArray([
              {
                id: `channel:${team.id}:${ch.id}`,
                chatType: "channel",
                topic: `${teamName} / ${chName}`,
                messages: msgArr,
              },
            ]),
          )
        }
      }
    }

    let recent = filterChatsSince(chats, overlapSinceIso(options.sinceIso))
    if (options.sharedFiles && !options.signal?.aborted) {
      const fileTool = ["teams_get_file", "teams_get_shared_file", "teams_read_file"].find((t) => client.hasTool(t))
      recent = await processSharedFiles(recent, {
        ...options.sharedFiles,
        download: fileTool
          ? async (att) => {
              const res = await client.callReadOnlyTool(fileTool, { url: att.contentUrl, name: att.name }).catch(() => null)
              const image = isRecord(res) ? extractImageContent(res.content) : null
              if (image) return { base64: image.base64 }
              const parsed = tryParseJsonFromToolResult(res)
              if (isRecord(parsed) && typeof parsed.base64 === "string") {
                return { base64: parsed.base64, mimeType: typeof parsed.mimeType === "string" ? parsed.mimeType : undefined }
              }
              return null
            }
          : undefined,
      })
    }
    return { chats: recent, detectedSelfName }
  } finally {
    await client.close()
  }
}

function overlapSinceIso(sinceIso?: string): string | undefined {
  if (!sinceIso) return undefined
  const ms = Date.parse(sinceIso)
  if (!Number.isFinite(ms)) return sinceIso
  return new Date(ms - 86_400_000).toISOString()
}

function filterChatsSince(chats: TeamsConversation[], sinceIso?: string): TeamsConversation[] {
  if (!sinceIso) return chats
  const out: TeamsConversation[] = []
  for (const chat of chats) {
    const msgs: TeamsChatMessage[] = chat.messages.filter((m) => m.createdUtc >= sinceIso)
    if (msgs.length > 0) {
      out.push({ ...chat, messages: msgs })
    }
  }
  return out
}

export async function readTeamsPeopleViaMcp(options: TeamsMcpOptions): Promise<TeamsPersonProfile[]> {
  const client = new ReadOnlyMcpStdioClient()
  await client.connect(options)
  try {
    await ensureSignedIn(client, options.pluginDisplayName)
    let profiles: TeamsPersonProfile[] = []

    const peopleTool = client.hasTool("teams_list_people")
      ? "teams_list_people"
      : client.hasTool("teams_list_users")
        ? "teams_list_users"
        : client.hasTool("teams_search_people")
          ? "teams_search_people"
          : ""

    if (peopleTool) {
      const res = await client.callReadOnlyTool(peopleTool, { query: "", limit: 200 }).catch(() => null)
      const parsed = tryParseJsonFromToolResult(res)
      const arr = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.people)
          ? parsed.people
          : isRecord(parsed) && Array.isArray(parsed.value)
            ? parsed.value
            : []
      profiles = parseTeamsPeopleArray(arr)
    } else if (client.hasTool("teams_list_chats")) {
      // Fall back to unique participant records exposed in chat metadata when no directory tool exists.
      const res = await client.callReadOnlyTool("teams_list_chats", { limit: 50 }).catch(() => null)
      const parsed = tryParseJsonFromToolResult(res)
      const rawChats = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.chats)
          ? parsed.chats
          : isRecord(parsed) && Array.isArray(parsed.value)
            ? parsed.value
            : []
      const members: unknown[] = []
      for (const c of rawChats) {
        if (isRecord(c) && Array.isArray(c.members)) members.push(...c.members)
      }
      profiles = parseTeamsPeopleArray(members)
    }

    const photoTool = client.hasTool("teams_get_user_photo")
      ? "teams_get_user_photo"
      : client.hasTool("teams_get_photo")
        ? "teams_get_photo"
        : ""

    if (photoTool && profiles.length > 0) {
      for (const p of profiles) {
        if (options.signal?.aborted) break
        if (p.photoBytesBase64) continue
        const photoRes = await client
          .callReadOnlyTool(photoTool, { userId: p.id, email: p.email })
          .catch(() => null)
        if (!isRecord(photoRes)) continue
        const img = extractImageContent(photoRes.content)
        if (img) {
          p.photoBytesBase64 = img.base64
          p.photoExt = img.ext
          continue
        }
        const parsedPhoto = tryParseJsonFromToolResult(photoRes)
        if (isRecord(parsedPhoto) && typeof parsedPhoto.base64 === "string" && parsedPhoto.base64.trim()) {
          p.photoBytesBase64 = parsedPhoto.base64.trim()
          p.photoExt = typeof parsedPhoto.ext === "string" ? parsedPhoto.ext : ".jpg"
        }
      }
    }

    return profiles
  } finally {
    await client.close()
  }
}
