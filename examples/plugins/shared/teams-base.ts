import * as fs from "node:fs/promises"
import * as path from "node:path"
import { contentVersionHex, slugify, type PluginSourceRecord } from "@/plugin-sdk"

export interface TeamsPersonProfile {
  id: string
  displayName: string
  email: string
  jobTitle?: string
  department?: string
  officeLocation?: string
}

export interface TeamsChatMessage {
  id: string
  senderName: string
  senderEmail?: string
  createdUtc: string
  body: string
}

export interface TeamsConversation {
  id: string
  chatType: "oneOnOne" | "group" | "meeting"
  topic?: string
  participants: string[]
  messages: TeamsChatMessage[]
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Converts "Lastname, Firstname" directory labels into "Firstname Lastname". */
export function normalizeDisplayName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Unknown Person"
  const commaIdx = trimmed.indexOf(",")
  if (commaIdx > 0) {
    const last = trimmed.slice(0, commaIdx).trim()
    const first = trimmed.slice(commaIdx + 1).trim()
    if (first && last && !first.includes(",")) {
      return `${first} ${last}`
    }
  }
  return trimmed
}

export function personSlug(nameOrEmail: string): string {
  const normalized = nameOrEmail.includes("@")
    ? nameOrEmail.split("@")[0].replace(/[._]+/g, " ")
    : normalizeDisplayName(nameOrEmail)
  return slugify(normalized)
}

export function cleanTeamsMessageHtml(raw: string): string {
  if (!raw.trim()) return ""
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function isoWeekKey(isoDateStr: string): { weekKey: string; monthKey: string; dateOnly: string } {
  const parsed = new Date(isoDateStr)
  const valid = Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
  const dateOnly = valid.toISOString().slice(0, 10)
  const monthKey = valid.toISOString().slice(0, 7)

  const utc = new Date(Date.UTC(valid.getUTCFullYear(), valid.getUTCMonth(), valid.getUTCDate()))
  const dayNum = utc.getUTCDay() || 7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  const weekKey = `${utc.getUTCFullYear()}-w${String(weekNo).padStart(2, "0")}`
  return { weekKey, monthKey, dateOnly }
}

export async function readTeamsPeopleFromFolder(exportFolder: string): Promise<TeamsPersonProfile[]> {
  const candidates = ["people.json", "users.json", "directory.json"]
  for (const fileName of candidates) {
    const full = path.join(exportFolder, fileName)
    const text = await fs.readFile(full, "utf8").catch(() => null)
    if (!text) continue
    const parsed: unknown = JSON.parse(text)
    const arr = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.value)
        ? parsed.value
        : []
    return parseTeamsPeopleArray(arr)
  }
  return []
}

export function parseTeamsPeopleArray(arr: readonly unknown[]): TeamsPersonProfile[] {
  const out: TeamsPersonProfile[] = []
  for (const item of arr) {
    if (!isRecord(item)) continue
    const rawName = typeof item.displayName === "string"
      ? item.displayName
      : typeof item.name === "string"
        ? item.name
        : ""
    const email = typeof item.mail === "string"
      ? item.mail.trim()
      : typeof item.userPrincipalName === "string"
        ? item.userPrincipalName.trim()
        : typeof item.email === "string"
          ? item.email.trim()
          : ""
    if (!rawName && !email) continue
    const displayName = normalizeDisplayName(rawName || email.split("@")[0])
    const id = typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : email || slugify(displayName)
    out.push({
      id,
      displayName,
      email,
      jobTitle: typeof item.jobTitle === "string" ? item.jobTitle.trim() : undefined,
      department: typeof item.department === "string" ? item.department.trim() : undefined,
      officeLocation: typeof item.officeLocation === "string" ? item.officeLocation.trim() : undefined,
    })
  }
  return out
}

export async function readTeamsChatsFromFolder(exportFolder: string): Promise<TeamsConversation[]> {
  const chatsFile = path.join(exportFolder, "chats.json")
  const text = await fs.readFile(chatsFile, "utf8").catch(() => null)
  if (text) {
    const parsed: unknown = JSON.parse(text)
    const arr = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.value)
        ? parsed.value
        : []
    return parseTeamsChatsArray(arr)
  }

  const entries = await fs.readdir(exportFolder, { withFileTypes: true }).catch(() => [])
  const out: TeamsConversation[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".chat.json")) continue
    const raw = await fs.readFile(path.join(exportFolder, entry.name), "utf8").catch(() => null)
    if (!raw) continue
    const parsed: unknown = JSON.parse(raw)
    out.push(...parseTeamsChatsArray(Array.isArray(parsed) ? parsed : [parsed]))
  }
  return out
}

export function parseTeamsChatsArray(arr: readonly unknown[]): TeamsConversation[] {
  const out: TeamsConversation[] = []
  for (const item of arr) {
    if (!isRecord(item)) continue
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : ""
    if (!id) continue
    const rawType = item.chatType
    const chatType: TeamsConversation["chatType"] =
      rawType === "group" || rawType === "meeting" ? rawType : "oneOnOne"
    const topic = typeof item.topic === "string" && item.topic.trim() ? item.topic.trim() : undefined
    const participants = Array.isArray(item.participants)
      ? item.participants.map((p) => normalizeDisplayName(String(p))).filter(Boolean)
      : []
    const rawMsgs = Array.isArray(item.messages) ? item.messages : []
    const messages: TeamsChatMessage[] = []
    for (const m of rawMsgs) {
      if (!isRecord(m)) continue
      const bodyRaw = typeof m.body === "string"
        ? m.body
        : isRecord(m.body) && typeof m.body.content === "string"
          ? m.body.content
          : ""
      const body = cleanTeamsMessageHtml(bodyRaw)
      if (!body) continue
      const senderName = normalizeDisplayName(
        typeof m.senderName === "string"
          ? m.senderName
          : isRecord(m.from) && isRecord(m.from.user) && typeof m.from.user.displayName === "string"
            ? m.from.user.displayName
            : "Participant",
      )
      const createdUtc = typeof m.createdDateTime === "string"
        ? m.createdDateTime
        : typeof m.createdUtc === "string"
          ? m.createdUtc
          : "2026-01-01T00:00:00Z"
      messages.push({
        id: typeof m.id === "string" ? m.id : `${id}-${messages.length + 1}`,
        senderName,
        senderEmail: typeof m.senderEmail === "string" ? m.senderEmail : undefined,
        createdUtc,
        body,
      })
    }
    if (messages.length > 0) {
      out.push({ id, chatType, topic, participants, messages })
    }
  }
  return out
}

export function formatDirectoryLine(profile: TeamsPersonProfile): string {
  const details = [
    profile.jobTitle,
    profile.department,
    profile.officeLocation,
    profile.email ? `<${profile.email}>` : undefined,
  ].filter(Boolean)
  return `**Directory:** ${profile.displayName}${details.length > 0 ? ` — ${details.join(" · ")}` : ""}`
}

export async function buildChatSourceRecords(
  chats: readonly TeamsConversation[],
  options: {
    selfName?: string
    digestMaxMessages: number
    dataClass: "public" | "internal" | "restricted"
  },
): Promise<PluginSourceRecord[]> {
  const selfNorm = options.selfName ? normalizeDisplayName(options.selfName).toLowerCase() : ""
  const records: PluginSourceRecord[] = []
  const digestByWeek = new Map<string, Array<{ title: string; dateOnly: string; people: string[]; count: number; sample: string }>>()

  // Split each conversation into ISO week buckets so ongoing 1:1 chats produce bounded weekly source files.
  const buckets = new Map<
    string,
    { chat: TeamsConversation; weekKey: string; monthKey: string; messages: TeamsChatMessage[] }
  >()

  for (const chat of chats) {
    for (const msg of chat.messages) {
      const { weekKey, monthKey } = isoWeekKey(msg.createdUtc)
      const bKey = `${chat.id}::${weekKey}`
      const existing = buckets.get(bKey) ?? { chat, weekKey, monthKey, messages: [] }
      existing.messages.push(msg)
      buckets.set(bKey, existing)
    }
  }

  const sortedBuckets = Array.from(buckets.values()).sort(
    (a, b) => a.weekKey.localeCompare(b.weekKey) || a.chat.id.localeCompare(b.chat.id),
  )

  for (const bucket of sortedBuckets) {
    const ordered = [...bucket.messages].sort((a, b) => a.createdUtc.localeCompare(b.createdUtc))
    const peopleSet = new Set<string>(bucket.chat.participants)
    for (const m of ordered) peopleSet.add(m.senderName)
    const people = Array.from(peopleSet).sort()
    const others = people.filter((p) => p.toLowerCase() !== selfNorm)

    const label = bucket.chat.topic
      ? bucket.chat.topic
      : bucket.chat.chatType === "oneOnOne" && others.length === 1
        ? `Chat with ${others[0]}`
        : others.length > 0
          ? `Group chat with ${others.slice(0, 2).join(", ")}`
          : `Teams ${bucket.chat.chatType}`

    const firstDate = isoWeekKey(ordered[0].createdUtc).dateOnly

    if (ordered.length <= options.digestMaxMessages) {
      const list = digestByWeek.get(bucket.weekKey) ?? []
      list.push({
        title: label,
        dateOnly: firstDate,
        people,
        count: ordered.length,
        sample: ordered[0].body.slice(0, 140).replace(/\n+/g, " "),
      })
      digestByWeek.set(bucket.weekKey, list)
      continue
    }

    const hash = (await contentVersionHex(`${bucket.chat.id}:${bucket.weekKey}`)).slice(0, 6)
    const slug = slugify(label)
    const relPath = `teams/${bucket.monthKey}/teams-${bucket.weekKey}-${slug}-${hash}.md`
    const peopleSlugs = people.map(personSlug)

    const lines: string[] = [
      "---",
      "type: teams",
      "connector: teams",
      `title: "${label.replace(/"/g, '\\"')}"`,
      `date: ${firstDate}`,
      `period: ${bucket.weekKey.toUpperCase()}`,
      `data_class: ${options.dataClass}`,
      `people: [${peopleSlugs.map((s) => `"${s}"`).join(", ")}]`,
      "tags: [teams]",
      "---",
      "",
      `# ${label} (${bucket.weekKey.toUpperCase()})`,
      "",
      `Participants: ${people.map((p) => `[[${personSlug(p)}|${p}]]`).join(", ")}`,
      "",
    ]

    for (const m of ordered) {
      const stamp = m.createdUtc.slice(0, 16).replace("T", " ")
      lines.push(`### ${stamp} — ${m.senderName}`, "", m.body, "")
    }

    records.push({
      id: `teams:${bucket.weekKey}:${hash}`,
      title: `${label} (${bucket.weekKey.toUpperCase()})`,
      date: firstDate,
      relativePath: relPath,
      dataClass: options.dataClass,
      tags: ["teams"],
      people,
      content: `${lines.join("\n").trimEnd()}\n`,
    })
  }

  for (const [weekKey, entries] of Array.from(digestByWeek.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const firstDate = entries[0]?.dateOnly ?? "2026-01-01"
    const lines: string[] = [
      "---",
      "type: teams-digest",
      "connector: teams",
      `title: "Teams Digest ${weekKey.toUpperCase()}"`,
      `date: ${firstDate}`,
      `data_class: ${options.dataClass}`,
      "tags: [teams, digest]",
      "---",
      "",
      `# Teams Digest (${weekKey.toUpperCase()})`,
      "",
    ]
    for (const e of entries) {
      lines.push(`- **${e.title}** (${e.dateOnly}, ${e.count} msg): ${e.sample}`)
    }
    records.push({
      id: `teams-digest:${weekKey}`,
      title: `Teams Digest ${weekKey.toUpperCase()}`,
      date: firstDate,
      relativePath: `teams/teams-digest-${weekKey}.md`,
      dataClass: options.dataClass,
      tags: ["teams", "digest"],
      content: `${lines.join("\n").trimEnd()}\n`,
    })
  }

  return records
}
