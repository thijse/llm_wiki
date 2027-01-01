import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  contentVersionHex,
  slugify,
  upsertHeaderOwnedSection,
  type PluginChange,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

export interface TeamsPersonProfile {
  id: string
  displayName: string
  email: string
  jobTitle?: string
  department?: string
  officeLocation?: string
  managerEmail?: string
  managerName?: string
  photoPath?: string
  photoBytesBase64?: string
  photoExt?: string
}

export interface TeamsChatAttachment {
  name: string
  contentUrl?: string
  textContent?: string
  base64?: string
  mimeType?: string
  /** Readable text or image description from the host; set once the file was processed. */
  summary?: string
}

export interface TeamsChatMessage {
  id: string
  senderName: string
  senderEmail?: string
  createdUtc: string
  body: string
  replies?: TeamsChatMessage[]
  attachments?: TeamsChatAttachment[]
}

export interface TeamsConversation {
  id: string
  chatType: "oneOnOne" | "group" | "meeting" | "channel"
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

const PHOTO_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg"] as const

export async function readTeamsPeopleFromFolder(exportFolder: string): Promise<TeamsPersonProfile[]> {
  const candidates = ["profiles.json", "people.json", "users.json", "directory.json"]
  let profiles: TeamsPersonProfile[] = []
  for (const fileName of candidates) {
    const full = path.join(exportFolder, fileName)
    const text = await fs.readFile(full, "utf8").catch(() => null)
    if (!text) continue
    const parsed: unknown = JSON.parse(text)
    const arr = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.value)
        ? parsed.value
        : isRecord(parsed) && Array.isArray(parsed.profiles)
          ? parsed.profiles
          : []
    profiles = parseTeamsPeopleArray(arr)
    break
  }

  for (const profile of profiles) {
    if (profile.photoBytesBase64) continue
    const loaded = await resolvePhotoFromFolder(exportFolder, profile)
    if (loaded) {
      profile.photoBytesBase64 = loaded.base64
      profile.photoExt = loaded.ext
    }
  }
  return profiles
}

async function resolvePhotoFromFolder(
  exportFolder: string,
  profile: TeamsPersonProfile,
): Promise<{ base64: string; ext: string } | null> {
  const rootResolved = path.resolve(exportFolder)
  const slug = personSlug(profile.displayName)
  const emailStem = profile.email ? profile.email.toLowerCase().trim() : ""
  const candidateRelPaths: string[] = []

  if (profile.photoPath) {
    candidateRelPaths.push(profile.photoPath)
  }
  for (const ext of PHOTO_EXTENSIONS) {
    candidateRelPaths.push(`photos/${slug}${ext}`)
    if (emailStem) {
      candidateRelPaths.push(`photos/${emailStem}${ext}`)
      candidateRelPaths.push(`photos/${emailStem.split("@")[0]}${ext}`)
    }
    candidateRelPaths.push(`${slug}${ext}`)
    if (emailStem) {
      candidateRelPaths.push(`${emailStem}${ext}`)
    }
  }

  for (const rel of candidateRelPaths) {
    const cleanRel = rel.replace(/^[/\\]+/, "")
    const full = path.resolve(exportFolder, cleanRel)
    if (!full.startsWith(rootResolved + path.sep) && full !== rootResolved) continue
    const ext = path.extname(full).toLowerCase()
    if (!PHOTO_EXTENSIONS.includes(ext as (typeof PHOTO_EXTENSIONS)[number])) continue
    const bytes = await fs.readFile(full).catch(() => null)
    if (bytes && bytes.length > 0) {
      return { base64: bytes.toString("base64"), ext }
    }
  }
  return null
}

function parseDataUriPhoto(raw: string): { base64: string; ext: string } | null {
  const m = /^data:image\/(jpeg|jpg|png|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw.trim())
  if (!m) return null
  const subtype = m[1].toLowerCase()
  const ext =
    subtype === "png"
      ? ".png"
      : subtype === "webp"
        ? ".webp"
        : subtype === "gif"
          ? ".gif"
          : subtype === "svg+xml"
            ? ".svg"
            : ".jpg"
  return { base64: m[2].replace(/\s+/g, ""), ext }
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
    const jobTitle = typeof item.jobTitle === "string"
      ? item.jobTitle.trim()
      : typeof item.title === "string"
        ? item.title.trim()
        : undefined
    const officeLocation = typeof item.officeLocation === "string"
      ? item.officeLocation.trim()
      : typeof item.office === "string"
        ? item.office.trim()
        : undefined
    const managerObj = isRecord(item.manager) ? item.manager : null
    const managerEmail = typeof item.managerEmail === "string"
      ? item.managerEmail.trim()
      : managerObj && typeof managerObj.mail === "string"
        ? managerObj.mail.trim()
        : managerObj && typeof managerObj.email === "string"
          ? managerObj.email.trim()
          : undefined
    const managerName = typeof item.managerName === "string"
      ? normalizeDisplayName(item.managerName)
      : managerObj && typeof managerObj.displayName === "string"
        ? normalizeDisplayName(managerObj.displayName)
        : undefined

    let photoPath: string | undefined
    let photoBytesBase64 = typeof item.photoBytesBase64 === "string" && item.photoBytesBase64.trim()
      ? item.photoBytesBase64.trim()
      : undefined
    let photoExt = typeof item.photoExt === "string" && item.photoExt.trim()
      ? item.photoExt.trim().toLowerCase()
      : undefined

    const rawPhoto = typeof item.photo === "string"
      ? item.photo.trim()
      : typeof item.photoPath === "string"
        ? item.photoPath.trim()
        : ""
    if (rawPhoto) {
      const inline = parseDataUriPhoto(rawPhoto)
      if (inline) {
        photoBytesBase64 = inline.base64
        photoExt = inline.ext
      } else {
        photoPath = rawPhoto
      }
    }

    out.push({
      id,
      displayName,
      email,
      jobTitle: jobTitle || undefined,
      department: typeof item.department === "string" && item.department.trim() ? item.department.trim() : undefined,
      officeLocation: officeLocation || undefined,
      managerEmail: managerEmail || undefined,
      managerName: managerName || undefined,
      photoPath,
      photoBytesBase64,
      photoExt,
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
      rawType === "group" || rawType === "meeting" || rawType === "channel" ? rawType : "oneOnOne"
    const topic = typeof item.topic === "string" && item.topic.trim() ? item.topic.trim() : undefined
    const participants = Array.isArray(item.participants)
      ? item.participants.map((p) => normalizeDisplayName(String(p))).filter(Boolean)
      : []
    const rawMsgs = Array.isArray(item.messages) ? item.messages : []
    const messages: TeamsChatMessage[] = []
    for (const m of rawMsgs) {
      const parsed = parseTeamsMessage(m, `${id}-${messages.length + 1}`)
      if (parsed) messages.push(parsed)
    }
    if (messages.length > 0) {
      out.push({ id, chatType, topic, participants, messages })
    }
  }
  return out
}

function parseTeamsAttachments(raw: unknown): TeamsChatAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TeamsChatAttachment[] = []
  for (const a of raw) {
    if (!isRecord(a)) continue
    const name = typeof a.name === "string" && a.name.trim() ? a.name.trim() : ""
    if (!name) continue
    out.push({
      name,
      contentUrl: typeof a.contentUrl === "string" ? a.contentUrl : undefined,
      textContent: typeof a.textContent === "string" ? a.textContent : undefined,
      base64: typeof a.base64 === "string" ? a.base64 : undefined,
      mimeType: typeof a.mimeType === "string"
        ? a.mimeType
        : typeof a.contentType === "string" ? a.contentType : undefined,
    })
  }
  return out.length > 0 ? out : undefined
}

function parseTeamsMessage(m: unknown, fallbackId: string): TeamsChatMessage | null {
  if (!isRecord(m)) return null
  const bodyRaw = typeof m.body === "string"
    ? m.body
    : isRecord(m.body) && typeof m.body.content === "string"
      ? m.body.content
      : ""
  const body = cleanTeamsMessageHtml(bodyRaw)
  const attachments = parseTeamsAttachments(m.attachments)
  if (!body && !attachments) return null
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
  const msgId = typeof m.id === "string" ? m.id : fallbackId
  const replies: TeamsChatMessage[] = []
  if (Array.isArray(m.replies)) {
    for (const r of m.replies) {
      const parsed = parseTeamsMessage(r, `${msgId}-r${replies.length + 1}`)
      if (parsed) replies.push(parsed)
    }
  }
  return {
    id: msgId,
    senderName,
    senderEmail: typeof m.senderEmail === "string" ? m.senderEmail : undefined,
    createdUtc,
    body: body || "(shared files)",
    ...(replies.length > 0 ? { replies } : {}),
    ...(attachments ? { attachments } : {}),
  }
}

export interface SharedFileSources {
  /** Folders that hold synced copies of shared files (for example a local OneDrive folder). */
  localFolders: readonly string[]
  /** Downloads a file by its link; return null when it cannot be fetched. */
  download?: (att: TeamsChatAttachment) => Promise<{ base64: string; mimeType?: string } | null>
  /** Turns file bytes or text into readable text (the host's attachment processing). */
  process: (att: { name: string; base64?: string; textContent?: string; mimeType?: string }) => Promise<{
    keep: boolean
    summary?: string
  }>
}

async function findLocalCopy(folders: readonly string[], name: string): Promise<string | null> {
  const base = path.basename(name)
  for (const folder of folders) {
    const stack = [folder]
    let visited = 0
    while (stack.length > 0 && visited < 5_000) {
      const dir = stack.pop() as string
      visited += 1
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) stack.push(full)
        else if (e.name.toLowerCase() === base.toLowerCase()) return full
      }
    }
  }
  return null
}

/**
 * Fills `summary` on each shared file of fresh messages. Tries the text the chat tool sent,
 * then a synced local copy (company file servers often refuse direct downloads), then a download.
 */
export async function processSharedFiles(
  chats: readonly TeamsConversation[],
  sources: SharedFileSources,
): Promise<TeamsConversation[]> {
  const handle = async (att: TeamsChatAttachment): Promise<TeamsChatAttachment> => {
    if (att.summary !== undefined) return att
    let input: { base64?: string; textContent?: string; mimeType?: string } | null = null
    if (att.textContent?.trim() || att.base64) {
      input = { textContent: att.textContent, base64: att.base64, mimeType: att.mimeType }
    } else {
      const local = await findLocalCopy(sources.localFolders, att.name)
      if (local) {
        input = { base64: (await fs.readFile(local)).toString("base64"), mimeType: att.mimeType }
      } else if (sources.download && att.contentUrl) {
        input = await sources.download(att)
      }
    }
    if (!input) return att
    const res = await sources.process({ name: att.name, ...input })
    return { name: att.name, contentUrl: att.contentUrl, mimeType: att.mimeType, summary: res.keep ? res.summary ?? "" : "" }
  }
  const out: TeamsConversation[] = []
  for (const chat of chats) {
    const messages: TeamsChatMessage[] = []
    for (const m of chat.messages) {
      const attachments = m.attachments ? await Promise.all(m.attachments.map(handle)) : undefined
      messages.push(attachments ? { ...m, attachments } : m)
    }
    out.push({ ...chat, messages })
  }
  return out
}

/** Adds newly fetched messages to a cached conversation; a message seen again replaces the cached copy. */
export function mergeConversation(
  cached: TeamsConversation | null | undefined,
  fresh: TeamsConversation,
): TeamsConversation {
  if (!cached) return fresh
  const byId = new Map<string, TeamsChatMessage>()
  for (const m of cached.messages) byId.set(m.id, m)
  for (const m of fresh.messages) byId.set(m.id, m)
  const participants = Array.from(new Set([...cached.participants, ...fresh.participants]))
  return {
    ...cached,
    ...fresh,
    topic: fresh.topic ?? cached.topic,
    participants,
    messages: Array.from(byId.values()).sort((a, b) => a.createdUtc.localeCompare(b.createdUtc)),
  }
}

/**
 * Keeps, per conversation, every cached message of the weeks that received a fresh message.
 * Weekly files are rewritten whole, so they must be built from all messages of that week.
 */
export function selectTouchedWeeks(
  merged: readonly TeamsConversation[],
  fresh: readonly TeamsConversation[],
): TeamsConversation[] {
  const touched = new Set<string>()
  const touchedDigestWeeks = new Set<string>()
  for (const chat of fresh) {
    for (const m of chat.messages) {
      const { weekKey } = isoWeekKey(m.createdUtc)
      touched.add(`${chat.id}::${weekKey}`)
      touchedDigestWeeks.add(weekKey)
    }
  }
  const out: TeamsConversation[] = []
  for (const chat of merged) {
    // A digest file lists every small chat of its week, so a touched week needs all chats of that week.
    const msgs = chat.messages.filter((m) => {
      const { weekKey } = isoWeekKey(m.createdUtc)
      return touched.has(`${chat.id}::${weekKey}`) || touchedDigestWeeks.has(weekKey)
    })
    if (msgs.length > 0) out.push({ ...chat, messages: msgs })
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

function resolveManagerProfile(
  profile: TeamsPersonProfile,
  byEmail: ReadonlyMap<string, TeamsPersonProfile>,
  byName: ReadonlyMap<string, TeamsPersonProfile>,
): TeamsPersonProfile | null {
  if (profile.managerEmail) {
    const found = byEmail.get(profile.managerEmail.toLowerCase())
    if (found && found !== profile) return found
  }
  if (profile.managerName) {
    const found = byName.get(profile.managerName.toLowerCase())
    if (found && found !== profile) return found
  }
  return null
}

function formatColleagueRef(name: string, knownPageSlugs: ReadonlySet<string>): string {
  const slug = personSlug(name)
  return knownPageSlugs.has(slug) ? `[[people/${slug}|${name}]]` : name
}

export function buildPersonProfileCard(
  profile: TeamsPersonProfile,
  allProfiles: readonly TeamsPersonProfile[],
  knownPageSlugs: ReadonlySet<string>,
  mediaMarkdownPath?: string,
): string {
  const byEmail = new Map<string, TeamsPersonProfile>()
  const byName = new Map<string, TeamsPersonProfile>()
  for (const p of allProfiles) {
    if (p.email) byEmail.set(p.email.toLowerCase(), p)
    byName.set(p.displayName.toLowerCase(), p)
  }

  const manager = resolveManagerProfile(profile, byEmail, byName)
  const managerDisplay = manager?.displayName ?? profile.managerName ?? profile.managerEmail

  const directReports = allProfiles
    .filter((p) => p !== profile && resolveManagerProfile(p, byEmail, byName) === profile)
    .map((p) => p.displayName)
    .sort((a, b) => a.localeCompare(b))

  const peers = manager
    ? allProfiles
        .filter((p) => p !== profile && resolveManagerProfile(p, byEmail, byName) === manager)
        .map((p) => p.displayName)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 8)
    : []

  const details: string[] = []
  if (profile.jobTitle) details.push(profile.jobTitle)
  if (profile.department) details.push(profile.department)
  if (profile.officeLocation) details.push(profile.officeLocation)
  if (profile.email) details.push(`<${profile.email}>`)
  if (managerDisplay) {
    details.push(`reports to ${formatColleagueRef(managerDisplay, knownPageSlugs)}`)
  }
  if (directReports.length > 0) {
    details.push(`team: ${directReports.map((n) => formatColleagueRef(n, knownPageSlugs)).join(", ")}`)
  }
  if (peers.length > 0) {
    details.push(`same manager: ${peers.map((n) => formatColleagueRef(n, knownPageSlugs)).join(", ")}`)
  }

  const directoryLine = details.length > 0
    ? `**Directory:** ${details.join(" · ")}`
    : `**Directory:** ${profile.displayName}`

  if (mediaMarkdownPath) {
    return `![Photo of ${profile.displayName}](${mediaMarkdownPath})\n\n${directoryLine}`
  }
  return directoryLine
}

export async function syncDirectoryProfilesToWiki(
  ctx: PluginRunContext,
  pluginId: string,
  profiles: readonly TeamsPersonProfile[],
  options: {
    updatePersonPages: boolean
    createMissingPages: boolean
  },
): Promise<{ pagesChanged: number; photosWritten: number }> {
  if (!options.updatePersonPages || profiles.length === 0) {
    return { pagesChanged: 0, photosWritten: 0 }
  }

  const aliasSlugByMention = new Map<string, string>()
  const ignoredMentions = new Set<string>()
  const rulesRes = await ctx.files.read<unknown>("people-rules").catch(() => null)
  const rawRules = rulesRes && isRecord(rulesRes.data) && Array.isArray(rulesRes.data.rules)
    ? rulesRes.data.rules
    : rulesRes && Array.isArray(rulesRes.data)
      ? rulesRes.data
      : []
  for (const r of rawRules) {
    if (!isRecord(r) || typeof r.mention !== "string" || !r.mention.trim()) continue
    if (typeof r.scopePage === "string" && r.scopePage.trim()) continue
    const key = r.mention.trim().toLowerCase()
    if (r.kind === "ignore") {
      ignoredMentions.add(key)
    } else if (r.kind === "alias" || r.kind === undefined) {
      const target = typeof r.targetSlug === "string" && r.targetSlug.trim()
        ? r.targetSlug.trim().replace(/\.md$/i, "").replace(/^wiki\//i, "").replace(/^people\//i, "")
        : typeof r.targetRelNoExt === "string" && r.targetRelNoExt.trim()
          ? r.targetRelNoExt.trim().replace(/\.md$/i, "").split("/").pop() ?? ""
          : ""
      if (target) aliasSlugByMention.set(key, target.toLowerCase())
    }
  }

  const allWiki = await ctx.wiki.list()
  const existingMap = new Map<string, string>()
  const knownPersonSlugs = new Set<string>()
  for (const p of allWiki) {
    existingMap.set(p.toLowerCase(), p)
    const m = /^wiki\/people\/([^/]+)\.md$/i.exec(p)
    if (m) knownPersonSlugs.add(m[1].toLowerCase())
  }

  const effectiveSlugFor = (displayName: string): string =>
    aliasSlugByMention.get(displayName.trim().toLowerCase()) ?? personSlug(displayName)

  if (options.createMissingPages) {
    for (const profile of profiles) {
      if (ignoredMentions.has(profile.displayName.trim().toLowerCase())) continue
      knownPersonSlugs.add(effectiveSlugFor(profile.displayName))
    }
  }

  let photosWritten = 0
  const changes: PluginChange[] = []

  for (const profile of profiles) {
    if (ctx.signal.aborted) break
    if (ignoredMentions.has(profile.displayName.trim().toLowerCase())) continue
    const slug = effectiveSlugFor(profile.displayName)
    const targetPath = `wiki/people/${slug}.md`
    const existingActual = existingMap.get(targetPath.toLowerCase())
    if (!existingActual && !options.createMissingPages) continue

    let mediaMarkdownPath: string | undefined
    if (profile.photoBytesBase64) {
      const ext = profile.photoExt && profile.photoExt.startsWith(".") ? profile.photoExt : ".jpg"
      const mediaRel = `people/${slug}${ext}`
      const res = await ctx.wiki.writeMedia(mediaRel, profile.photoBytesBase64)
      if (res.written) photosWritten += 1
      mediaMarkdownPath = `../media/${mediaRel}`
    }

    const cardBody = buildPersonProfileCard(profile, profiles, knownPersonSlugs, mediaMarkdownPath)
    if (existingActual) {
      const page = await ctx.wiki.read(existingActual)
      const updated = upsertHeaderOwnedSection(page.content, pluginId, "profile", cardBody)
      if (updated !== page.content) {
        changes.push({
          path: existingActual,
          action: "write",
          mode: "apply",
          content: updated,
          baseVersion: page.version,
          reason: `Updated directory profile for ${profile.displayName}`,
        })
      }
    } else {
      const today = new Date().toISOString().slice(0, 10)
      const header = [
        "---",
        `title: "${profile.displayName.replace(/"/g, '\\"')}"`,
        "type: person",
        `updated: ${today}`,
        "tags: [person]",
        "---",
        "",
        `# ${profile.displayName}`,
      ].join("\n")
      const createdContent = upsertHeaderOwnedSection(null, pluginId, "profile", cardBody, header)
      changes.push({
        path: targetPath,
        action: "write",
        mode: "apply",
        content: createdContent,
        reason: `Created directory profile page for ${profile.displayName}`,
      })
    }
  }

  let pagesChanged = 0
  if (changes.length > 0) {
    const receipts = await ctx.changes.submit(changes)
    pagesChanged = receipts.filter((r) => r.outcome === "written").length
  }

  return { pagesChanged, photosWritten }
}

// Teams system conversations (ids starting "48:", such as notes to self, calls and notifications) hold no chat.
const SYSTEM_CHAT_RE = /^48:/
// Call-log and meeting system lines that Teams adds as messages.
const CALL_LOG_RE = /^(?:call started|call ended|started a call|missed call|meeting started|meeting ended|recording (?:started|stopped)|transcription (?:started|stopped))\b/i
// A shared password, code or key: a keyword, then ":", "=" or "is", then a value that holds a digit or a symbol.
// Only the value is masked, so "pin this message" or "the token budget" stay as they are.
const CREDENTIAL_RE =
  /\b(password|passwd|pwd|passcode|pin|otp|one[- ]time code|api[ _-]?key|secret|token)(\s*(?::|=|\bis\b)\s*["']?)(?=[^\s"']*[\d!@#$%^&*_+=~-])[^\s"']{4,}/gi
// Words that make a short message a greeting or thanks with no content. Longer words come first, and a word
// must end there, so "okay" is not read as "ok" plus "ay".
const SMALL_TALK_RE =
  /^(?:good (?:morning|afternoon|evening)|thank you|see you|thanks|hello|morning|okay|noted|perfect|cheers|great|sure|nice|cool|hey|thx|bye|lol|yes|hi|ty|ok|no|np|k|ha+)(?![\p{L}\p{N}])[\s!.,?]*|^(?::-?\)|(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D)+)[\s!.,?]*/iu

/** The rules-only part of Teams triage: what to leave out and what to clean before anything else. */
export interface TeamsTriageRules {
  /** Leave out Teams system conversations (ids starting "48:"). */
  skipSystemChats: boolean
  /** Remove call-log lines ("Call started", "Recording stopped"). */
  dropCallLogs: boolean
  /** Mask passwords, codes and keys shared in messages. */
  maskCredentials: boolean
  /** A week in which every message is at most this many words of greeting or thanks, with no files, is left out. */
  trivialWordLimit: number
}

export const DEFAULT_TEAMS_TRIAGE_RULES: TeamsTriageRules = {
  skipSystemChats: true,
  dropCallLogs: true,
  maskCredentials: true,
  trivialWordLimit: 6,
}

/** True when the message is only a greeting, thanks or short acknowledgement within the word limit. */
export function isSmallTalk(body: string, wordLimit: number): boolean {
  const text = body.trim()
  if (!text) return true
  if (text.split(/\s+/).length > wordLimit) return false
  // Remove every small-talk word; if nothing of substance is left, the message is small talk.
  let rest = text
  for (let i = 0; i < wordLimit && rest; i += 1) {
    const next = rest.replace(SMALL_TALK_RE, "").trim()
    if (next === rest) break
    rest = next
  }
  return rest === "" || /^[\s\p{P}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*$/u.test(rest)
}

/** Replaces the value of a shared password, code or key with a placeholder; the rest of the message stays. */
export function maskCredentials(text: string): string {
  return text.replace(CREDENTIAL_RE, (_m, word: string, sep: string) => `${word}${sep}[REDACTED_SECRET]`)
}

/**
 * Applies the Teams rules to conversations before they are grouped: leaves out system chats, removes call-log
 * messages and masks shared passwords and codes. Returns the cleaned conversations and how many messages were
 * removed.
 */
export function applyTeamsRules(
  chats: readonly TeamsConversation[],
  rules: TeamsTriageRules = DEFAULT_TEAMS_TRIAGE_RULES,
): { chats: TeamsConversation[]; removedMessages: number; skippedChats: number } {
  let removedMessages = 0
  let skippedChats = 0
  const out: TeamsConversation[] = []
  for (const chat of chats) {
    if (rules.skipSystemChats && SYSTEM_CHAT_RE.test(chat.id)) {
      skippedChats += 1
      continue
    }
    const keep = (m: TeamsChatMessage): boolean => !(rules.dropCallLogs && CALL_LOG_RE.test(m.body.trim()))
    const clean = (m: TeamsChatMessage): TeamsChatMessage =>
      rules.maskCredentials ? { ...m, body: maskCredentials(m.body) } : m
    const messages = chat.messages
      .filter((m) => {
        const k = keep(m)
        if (!k) removedMessages += 1
        return k
      })
      .map((m) => clean(m.replies ? { ...m, replies: m.replies.filter(keep).map(clean) } : m))
    if (messages.length > 0) out.push({ ...chat, messages })
    else skippedChats += 1
  }
  return { chats: out, removedMessages, skippedChats }
}

/** True when every message of the week is small talk and no files were shared, so the week is not worth keeping. */
export function isTrivialWeek(messages: readonly TeamsChatMessage[], wordLimit: number): boolean {
  return messages.every(
    (m) =>
      !(m.attachments && m.attachments.length > 0) &&
      isSmallTalk(m.body, wordLimit) &&
      (m.replies ?? []).every((r) => isSmallTalk(r.body, wordLimit)),
  )
}

/**
 * A short view of one chat week for the triage model: the people with their job titles when known, then one
 * "Sender: text" line per message (each cut to 2,000 characters, all to 3,000) and the names of shared files.
 */
export function chatTriageText(
  label: string,
  messages: readonly TeamsChatMessage[],
  people: readonly string[],
  roles: ReadonlyMap<string, string> = new Map(),
): string {
  const cut = (s: string, n: number) =>
    s.length <= n ? s : n <= 3 ? s.slice(0, Math.max(0, n)) : `${s.slice(0, n - 3).trimEnd()}...`
  const lines = [`Chat: ${label}`]
  lines.push(
    `People: ${people.map((p) => (roles.get(p.toLowerCase()) ? `${p} (${roles.get(p.toLowerCase())})` : p)).join(", ")}`,
    "",
  )
  let used = lines.join("\n").length
  // File names are collected first, so files shared after the cap are still listed.
  const files = new Set(messages.flatMap((m) => (m.attachments ?? []).map((a) => a.name)))
  for (const m of messages) {
    const parts = [m, ...(m.replies ?? [])]
    for (const p of parts) {
      const line = `${p.senderName}: ${cut(p.body.replace(/\s+/g, " ").trim(), 2_000)}`
      if (used + line.length > 3_000) {
        lines.push(cut(line, Math.max(0, 3_000 - used)))
        used = 3_000
        break
      }
      lines.push(line)
      used += line.length + 1
    }
    if (used >= 3_000) break
  }
  if (files.size > 0) lines.push(`Shared files: ${Array.from(files).join(", ")}`)
  return lines.join("\n").trim()
}

/** What the record builder returns for each chat week besides the record: what triage needs. */
export interface ChatTriageInfo {
  /** The short text for the triage model. */
  triageText: string
  /** The chat's id, used as the triage group so earlier decisions on the same chat guide the model. */
  group: string
  /** True when the week held only small talk and no files. */
  trivial: boolean
  /** The line for the weekly digest if triage rates the week low: how many messages and the last one. */
  digestLine: string
  /** Messages and replies in the week; triage judges the week again when it grows. */
  messageCount: number
  /** Files shared in the week. */
  attachmentCount: number
}

export async function buildChatSourceRecords(
  chats: readonly TeamsConversation[],
  options: {
    selfName?: string
    digestMaxMessages: number
    dataClass: "public" | "internal" | "restricted"
    /** Job titles by lower-case display name, shown to the triage model. */
    roles?: ReadonlyMap<string, string>
    /** Filled with triage information per record id when given. */
    triageInfo?: Map<string, ChatTriageInfo>
    /** Word limit for a trivial week; defaults to the Teams rules default. */
    trivialWordLimit?: number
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
    const hasMine = Boolean(selfNorm && ordered.some((m) => m.senderName.toLowerCase() === selfNorm))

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
      ...(hasMine ? ["mine: true"] : []),
      `people: [${peopleSlugs.map((s) => `"${s}"`).join(", ")}]`,
      `tags: [teams, ${bucket.chat.chatType}]`,
      "---",
      "",
      `# ${label} (${bucket.weekKey.toUpperCase()})`,
      "",
      `Participants: ${people.map((p) => `[[${personSlug(p)}|${p}]]`).join(", ")}`,
      "",
    ]

    for (const m of ordered) {
      const stamp = m.createdUtc.slice(0, 16).replace("T", " ")
      const mineTag = selfNorm && m.senderName.toLowerCase() === selfNorm ? " (me)" : ""
      lines.push(`### ${stamp} — ${m.senderName}${mineTag}`, "", m.body, "")
      if (m.attachments && m.attachments.length > 0) {
        lines.push(`Shared files: ${m.attachments.map((a) => a.name).join(", ")}`, "")
        for (const a of m.attachments) {
          if (a.summary?.trim()) lines.push(`#### Shared file: ${a.name}`, "", a.summary.trim(), "")
        }
      }
      if (m.replies && m.replies.length > 0) {
        for (const r of m.replies) {
          const rStamp = r.createdUtc.slice(0, 16).replace("T", " ")
          const rMine = selfNorm && r.senderName.toLowerCase() === selfNorm ? " (me)" : ""
          lines.push(`> **${r.senderName}${rMine}** (${rStamp}): ${r.body.replace(/\n+/g, " ")}`)
        }
        lines.push("")
      }
    }

    options.triageInfo?.set(`teams:${bucket.weekKey}:${hash}`, {
      triageText: chatTriageText(label, ordered, people, options.roles),
      group: bucket.chat.id,
      trivial: isTrivialWeek(ordered, options.trivialWordLimit ?? DEFAULT_TEAMS_TRIAGE_RULES.trivialWordLimit),
      digestLine: `${ordered.length} messages, last from ${ordered[ordered.length - 1].senderName}: ${ordered[ordered.length - 1].body.replace(/\s+/g, " ").trim().slice(0, 160)}`,
      messageCount: ordered.reduce((n, m) => n + 1 + (m.replies?.length ?? 0), 0),
      attachmentCount: ordered.reduce((n, m) => n + (m.attachments?.length ?? 0), 0),
    })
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
