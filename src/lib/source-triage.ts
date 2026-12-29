/**
 * Shared multi-stage source triage, deterministic redaction, precedent learning,
 * `"In short"` distillation, and Triage Inbox storage.
 *
 * Stage 0: Deterministic redaction (secrets, phones, meeting join blocks, signatures)
 *          and zero-cost noise pre-filters (bulk mail, Teams 48: feeds, call logs).
 * Stage 1: `light` model triage + structured distillation (`knowledge`, `asks`, `peopleRoles`),
 *          cached in `.llm-wiki/triage-cache.json` with message/attachment growth detection
 *          and a self-learning precedent stack (up to 6 prior verdicts, `by: "user"` first).
 * Stage 2: `medium` model second-look on `unsure` items.
 * Stage 3: Triage Inbox (`.llm-wiki/triage-inbox.json`) holding still-unsure items out of
 *          `raw/sources/` until the user resolves them in Review -> Triage.
 */
import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import {
  ensureCommentHeaderOnRawJson,
  parseCommentedJson,
  stringifyCommentedJson,
} from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import { generateWithModelRole, type DataClass } from "@/lib/platform-services"
import { isRecord } from "@/rpc/params"

export type TriageScope = "work" | "personal" | "unsure"
export type TriageValue = "high" | "low" | "none" | "unsure"
export type TriageAuthor = "deterministic" | "light" | "medium" | "user"

export interface TriageAskItem {
  from?: string
  to?: string
  what: string
  due?: string
}

export interface TriageVerdict {
  id: string
  pluginId: string
  title: string
  scope: TriageScope
  value: TriageValue
  messageCount: number
  attachmentCount: number
  knowledge?: string
  asks?: TriageAskItem[]
  peopleRoles?: Record<string, string>
  attachmentNotes?: Array<{ name: string; keep: boolean; gist?: string }>
  participants?: string[]
  by: TriageAuthor
  reason?: string
  updatedAt: string
}

export interface TriageInboxItem {
  id: string
  pluginId: string
  title: string
  date?: string
  relativePath?: string
  previewText: string
  content: string
  dataClass?: DataClass
  tags?: string[]
  people?: string[]
  projects?: string[]
  messageCount: number
  attachmentCount: number
  suggestedScope: TriageScope
  suggestedValue: TriageValue
  knowledge?: string
  reason?: string
  createdAt: string
}

export interface TriageCandidateInput {
  id: string
  title: string
  content: string
  /** Optional smaller text used for triage (for example AI chat user questions only). */
  triageText?: string
  date?: string
  relativePath?: string
  dataClass?: DataClass
  tags?: string[]
  people?: string[]
  projects?: string[]
  headers?: Record<string, string>
  recipientCount?: number
  messageCount?: number
  attachmentCount?: number
  attachmentNames?: string[]
  /** When true, skip Stage 1/2 LLM calls and use deterministic rules + cache only. */
  useAi?: boolean
}

export interface TriageCandidateDecision {
  id: string
  action: "high" | "low" | "skip" | "inbox"
  verdict: TriageVerdict
  redactedContent: string
  inShortBlock?: string
}

const TRIAGE_CACHE_HEADER: readonly string[] = [
  "Source Triage Verdict Cache (.llm-wiki/triage-cache.json)",
  "Caches work/personal and high/low/none verdicts per source item so unchanged items cost zero tokens.",
  "Verdicts with \"by\": \"user\" are locked and teach future runs as precedents.",
  "Comments (// or /* ... */) and trailing commas are allowed and preserved.",
]

const TRIAGE_INBOX_HEADER: readonly string[] = [
  "Triage Inbox (.llm-wiki/triage-inbox.json)",
  "Holds uncertain items out of raw/sources/ until you choose Work, Personal, or Leave out in Review -> Triage.",
]

/** Path of the project's `.llm-wiki/triage-cache.json` file. */
function triageCachePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/triage-cache.json`
}

/** Path of the project's `.llm-wiki/triage-inbox.json` file. */
function triageInboxPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/triage-inbox.json`
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi,
  /\b(password|passwd|pwd|api[_-]?key|secret|token)\s*[:=]\s*["']?[^\s"']{6,}["']?/gi,
]

const MEETING_JOIN_BLOCK_RE =
  /(?:_{10,}|-{10,})\s*(?:\r?\n)*(?:Microsoft Teams|Join Zoom Meeting|Join Webex)[\s\S]{0,1200}?(?:Meeting ID|Passcode|Dial in by phone|Learn More|Meeting options)[^\n]*(?:\r?\n.*){0,6}/gi

const SIGNATURE_SPLIT_RE =
  /\r?\n--\s*\r?\n[\s\S]{0,600}$/

const PHONE_RE =
  /(?:\+?\d{1,3}[\s.-]?)?\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{1,4})?/g

/** Masks keys, tokens, passwords and phone numbers, and removes meeting join details and a trailing email signature. */
export function redactSensitiveText(text: string): string {
  let out = text
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED_SECRET]")
  }
  out = out.replace(MEETING_JOIN_BLOCK_RE, "\n[Meeting join details removed]\n")
  out = out.replace(PHONE_RE, "[REDACTED_PHONE]")
  out = out.replace(SIGNATURE_SPLIT_RE, "\n")
  return out.replace(/\n{3,}/g, "\n\n").trim()
}

/**
 * Recognizes items that are not worth reading without asking a model: mailing lists, mails to 50 or more people,
 * Teams system feeds, empty bodies, and short greetings or call logs. Returns the reason when it finds one.
 */
export function isBulkOrNoiseSource(item: {
  id?: string
  title?: string
  content: string
  headers?: Record<string, string>
  recipientCount?: number
}): { noise: boolean; reason?: string } {
  const headers = item.headers ?? {}
  const lowerHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v.toLowerCase()
  }

  if (lowerHeaders["list-unsubscribe"] || lowerHeaders["precedence"] === "bulk" || lowerHeaders["precedence"] === "list") {
    return { noise: true, reason: "Bulk or mailing-list header" }
  }
  if ((item.recipientCount ?? 0) >= 50) {
    return { noise: true, reason: "Mass distribution (50+ recipients)" }
  }
  if (item.id && /^48:/i.test(item.id)) {
    return { noise: true, reason: "Teams system feed (48:)" }
  }

  const body = item.content.trim()
  if (!body) return { noise: true, reason: "Empty body" }

  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("---"))
  if (lines.length > 0 && lines.length <= 3) {
    const joined = lines.join(" ").toLowerCase()
    if (/^(?:hi|hello|hey|thanks|thank you|thx|ok|okay|noted|sounds good|good morning|joining in \d+ min)[.!?\s]*$/i.test(joined)) {
      return { noise: true, reason: "Greeting or acknowledgement only" }
    }
    if (/^(?:call started|call ended|started a call|missed call)/i.test(joined)) {
      return { noise: true, reason: "Call log only" }
    }
  }

  return { noise: false }
}

/** Reads the saved verdicts by key; returns an empty object when the file is missing or unreadable. */
export async function loadTriageCache(projectPath: string): Promise<Record<string, TriageVerdict>> {
  const path = triageCachePath(projectPath)
  if (!(await fileExists(path).catch(() => false))) return {}
  try {
    const parsed = parseCommentedJson<unknown>(await readFile(path))
    if (!isRecord(parsed)) return {}
    const out: Record<string, TriageVerdict> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (!isRecord(v) || typeof v.id !== "string") continue
      out[k] = v as unknown as TriageVerdict
    }
    return out
  } catch {
    return {}
  }
}

/** Writes the verdicts back, keeping the comments that the user added to the file. */
export async function saveTriageCache(
  projectPath: string,
  cache: Record<string, TriageVerdict>,
): Promise<void> {
  const pp = normalizePath(projectPath)
  const path = triageCachePath(pp)
  const existingText = await readFile(path).catch(() => null)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(
    path,
    stringifyCommentedJson(cache, {
      defaultHeader: TRIAGE_CACHE_HEADER,
      existingText,
    }),
  )
}

/** Reads the items waiting for the user's decision; returns an empty list when the file is missing or unreadable. */
export async function loadTriageInbox(projectPath: string): Promise<TriageInboxItem[]> {
  const path = triageInboxPath(projectPath)
  if (!(await fileExists(path).catch(() => false))) return []
  try {
    const parsed = parseCommentedJson<unknown>(await readFile(path))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is TriageInboxItem => isRecord(x) && typeof x.id === "string")
  } catch {
    return []
  }
}

/** Writes the waiting items back, keeping the comments that the user added to the file. */
export async function saveTriageInbox(
  projectPath: string,
  items: readonly TriageInboxItem[],
): Promise<void> {
  const pp = normalizePath(projectPath)
  const path = triageInboxPath(pp)
  const existingText = await readFile(path).catch(() => null)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(
    path,
    stringifyCommentedJson(items, {
      defaultHeader: TRIAGE_INBOX_HEADER,
      existingText,
    }),
  )
}

/** Cache key for an item: the plugin id and the item id, joined with `::`. */
function cacheKey(pluginId: string, id: string): string {
  return `${pluginId}::${id}`
}

/**
 * Picks up to `limit` earlier verdicts that look like this item, by shared title words and participants.
 * Verdicts the user made count much more; they are shown to the model as examples.
 */
export function selectPrecedents(
  cache: Readonly<Record<string, TriageVerdict>>,
  item: { id: string; title: string; participants?: readonly string[] },
  limit = 6,
): TriageVerdict[] {
  const titleWords = new Set(
    item.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  )
  const participants = new Set((item.participants ?? []).map((p) => p.toLowerCase()))

  const scored: Array<{ score: number; verdict: TriageVerdict }> = []
  for (const verdict of Object.values(cache)) {
    if (verdict.id === item.id) continue
    let score = verdict.by === "user" ? 10 : 1
    const vTitleWords = verdict.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3)
    const overlap = vTitleWords.filter((w) => titleWords.has(w)).length
    score += overlap * 3
    const pOverlap = (verdict.participants ?? []).filter((p) =>
      participants.has(p.toLowerCase()),
    ).length
    score += pOverlap * 4
    if (score > 1) scored.push({ score, verdict })
  }

  return scored
    .sort((a, b) => b.score - a.score || b.verdict.updatedAt.localeCompare(a.verdict.updatedAt))
    .slice(0, limit)
    .map((s) => s.verdict)
}

/** Takes the JSON object from a model answer, also inside a code fence; null when there is no valid object. */
function parseJsonObjectFromModel(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Builds the Markdown summary for a kept item: the key fact, asks, people's roles and the attachments worth keeping. */
export function formatInShortBlock(verdict: Pick<TriageVerdict, "knowledge" | "asks" | "peopleRoles" | "attachmentNotes">): string {
  const lines: string[] = []
  if (verdict.knowledge?.trim()) {
    lines.push(`**In short:** ${verdict.knowledge.trim()}`)
  }
  if (verdict.asks && verdict.asks.length > 0) {
    lines.push("")
    lines.push("**Asks & commitments:**")
    for (const ask of verdict.asks) {
      const who = [ask.from, ask.to ? `to ${ask.to}` : undefined].filter(Boolean).join(" ")
      const due = ask.due ? ` (due ${ask.due})` : ""
      lines.push(`- ${who ? `${who}: ` : ""}${ask.what}${due}`)
    }
  }
  if (verdict.peopleRoles && Object.keys(verdict.peopleRoles).length > 0) {
    const roles = Object.entries(verdict.peopleRoles)
      .map(([name, role]) => `${name} (${role})`)
      .join(", ")
    lines.push("")
    lines.push(`**People roles:** ${roles}`)
  }
  if (verdict.attachmentNotes && verdict.attachmentNotes.length > 0) {
    const kept = verdict.attachmentNotes.filter((a) => a.keep)
    if (kept.length > 0) {
      lines.push("")
      lines.push("**Key attachments:**")
      for (const att of kept) {
        lines.push(`- ${att.name}${att.gist ? `: ${att.gist}` : ""}`)
      }
    }
  }
  return lines.join("\n").trim()
}

/** Personal items and items of no value are skipped, unsure ones go to the inbox, the rest are kept as high or low value. */
function actionFromVerdict(verdict: TriageVerdict): "high" | "low" | "skip" | "inbox" {
  if (verdict.scope === "personal" || verdict.value === "none") return "skip"
  if (verdict.scope === "unsure" || verdict.value === "unsure") return "inbox"
  return verdict.value === "low" ? "low" : "high"
}

/**
 * Decides for each item whether to keep, skip or hold it for the user. Noise is skipped, unchanged items reuse the
 * saved verdict, and others ask the light model (then the medium one when unsure) only when AI is turned on.
 */
export async function triageSourceCandidates(
  projectPath: string,
  pluginId: string,
  candidates: readonly TriageCandidateInput[],
  options?: { useAi?: boolean },
): Promise<TriageCandidateDecision[]> {
  const cache = await loadTriageCache(projectPath)
  const inbox = await loadTriageInbox(projectPath)
  const inboxMap = new Map(inbox.map((item) => [`${item.pluginId}::${item.id}`, item]))
  let cacheDirty = false
  let inboxDirty = false
  const decisions: TriageCandidateDecision[] = []

  const purposeText = await readFile(`${normalizePath(projectPath)}/purpose.md`).catch(() => "")

  for (const item of candidates) {
    const redactedContent = redactSensitiveText(item.content)
    const msgCount = item.messageCount ?? 1
    const attCount = item.attachmentCount ?? 0

    const noise = isBulkOrNoiseSource({
      id: item.id,
      title: item.title,
      content: redactedContent,
      headers: item.headers,
      recipientCount: item.recipientCount,
    })
    if (noise.noise) {
      const verdict: TriageVerdict = {
        id: item.id,
        pluginId,
        title: item.title,
        scope: "work",
        value: "none",
        messageCount: msgCount,
        attachmentCount: attCount,
        participants: item.people,
        by: "deterministic",
        reason: noise.reason,
        updatedAt: new Date().toISOString(),
      }
      decisions.push({ id: item.id, action: "skip", verdict, redactedContent })
      continue
    }

    const key = cacheKey(pluginId, item.id)
    const cached = cache[key]
    const unchanged =
      cached &&
      (cached.by === "user" ||
        (cached.messageCount === msgCount && cached.attachmentCount === attCount))

    if (unchanged) {
      const action = actionFromVerdict(cached)
      decisions.push({
        id: item.id,
        action,
        verdict: cached,
        redactedContent,
        inShortBlock: action === "high" ? formatInShortBlock(cached) : undefined,
      })
      continue
    }

    const useAi = item.useAi ?? options?.useAi ?? false
    if (!useAi) {
      const fallback: TriageVerdict = {
        id: item.id,
        pluginId,
        title: item.title,
        scope: "work",
        value: "high",
        messageCount: msgCount,
        attachmentCount: attCount,
        participants: item.people,
        by: "deterministic",
        updatedAt: new Date().toISOString(),
      }
      decisions.push({ id: item.id, action: "high", verdict: fallback, redactedContent })
      continue
    }

    const precedents = selectPrecedents(cache, {
      id: item.id,
      title: item.title,
      participants: item.people,
    })
    const precedentBlock = precedents.length > 0
      ? `Earlier decisions for reference:\n${precedents
          .map((p) => `- "${p.title}" -> scope=${p.scope}, value=${p.value} (by ${p.by}${p.reason ? `: ${p.reason}` : ""})`)
          .join("\n")}\n\n`
      : ""

    const triageBody = (item.triageText ?? redactedContent).slice(0, 6_000)
    const prompt = [
      "Classify this source item for a work knowledge base and distill key facts.",
      purposeText ? `Project purpose:\n${purposeText.slice(0, 800)}\n` : "",
      precedentBlock,
      `Title: ${item.title}`,
      item.people?.length ? `Participants: ${item.people.join(", ")}` : "",
      item.attachmentNames?.length ? `Attachments: ${item.attachmentNames.join(", ")}` : "",
      "Content:",
      triageBody,
      "",
      'Reply with JSON only: {"scope":"work"|"personal"|"unsure","value":"high"|"low"|"none"|"unsure","knowledge":"one concise sentence","asks":[{"from":"","to":"","what":"","due":""}],"peopleRoles":{"Name":"Role"},"attachments":[{"name":"","keep":true,"gist":"one sentence"}],"reason":"short reason"}',
      item.attachmentNames?.length
        ? "For each attachment, say whether it is worth keeping and what it is about in one sentence."
        : "",
    ]
      .filter(Boolean)
      .join("\n")

    let verdict: TriageVerdict = {
      id: item.id,
      pluginId,
      title: item.title,
      scope: "work",
      value: "high",
      messageCount: msgCount,
      attachmentCount: attCount,
      participants: item.people,
      by: "light",
      updatedAt: new Date().toISOString(),
    }

    try {
      const stage1 = await generateWithModelRole({
        projectPath,
        role: "light",
        userPrompt: prompt,
        dataClass: item.dataClass ?? "internal",
        maxTokens: 450,
      })
      const parsed1 = parseJsonObjectFromModel(stage1.text)
      if (parsed1) {
        verdict = mergeModelTriageResult(verdict, parsed1, "light")
      }

      // Stage 2: medium model second-look for unsure items.
      if (verdict.scope === "unsure" || verdict.value === "unsure") {
        const stage2 = await generateWithModelRole({
          projectPath,
          role: "medium",
          userPrompt: `${prompt}\n\nStage 1 was unsure (${verdict.reason ?? "ambiguous"}). Make a careful decision.`,
          dataClass: item.dataClass ?? "internal",
          maxTokens: 500,
        })
        const parsed2 = parseJsonObjectFromModel(stage2.text)
        if (parsed2) {
          verdict = mergeModelTriageResult(verdict, parsed2, "medium")
        }
      }
    } catch {
      // If no model is configured or offline, keep item instead of dropping it.
      verdict.by = "deterministic"
      verdict.scope = "work"
      verdict.value = "high"
    }

    cache[key] = verdict
    cacheDirty = true

    const action = actionFromVerdict(verdict)
    if (action === "inbox") {
      inboxMap.set(key, {
        id: item.id,
        pluginId,
        title: item.title,
        date: item.date,
        relativePath: item.relativePath,
        previewText: redactedContent.slice(0, 500),
        content: redactedContent,
        dataClass: item.dataClass,
        tags: item.tags,
        people: item.people,
        projects: item.projects,
        messageCount: msgCount,
        attachmentCount: attCount,
        suggestedScope: verdict.scope,
        suggestedValue: verdict.value,
        knowledge: verdict.knowledge,
        reason: verdict.reason,
        createdAt: new Date().toISOString(),
      })
      inboxDirty = true
    } else if (inboxMap.delete(key)) {
      inboxDirty = true
    }

    decisions.push({
      id: item.id,
      action,
      verdict,
      redactedContent,
      inShortBlock: action === "high" ? formatInShortBlock(verdict) : undefined,
    })
  }

  if (cacheDirty) await saveTriageCache(projectPath, cache)
  if (inboxDirty) await saveTriageInbox(projectPath, Array.from(inboxMap.values()))
  return decisions
}

/** Copies the valid fields of the model's answer onto the verdict and keeps the earlier values where the answer is missing or invalid. */
function mergeModelTriageResult(
  base: TriageVerdict,
  parsed: Record<string, unknown>,
  by: "light" | "medium",
): TriageVerdict {
  const scopeRaw = parsed.scope
  const scope: TriageScope =
    scopeRaw === "personal" || scopeRaw === "unsure" || scopeRaw === "work"
      ? scopeRaw
      : base.scope
  const valueRaw = parsed.value
  const value: TriageValue =
    valueRaw === "low" || valueRaw === "none" || valueRaw === "unsure" || valueRaw === "high"
      ? valueRaw
      : base.value

  const asks: TriageAskItem[] = []
  if (Array.isArray(parsed.asks)) {
    for (const a of parsed.asks) {
      if (!isRecord(a) || typeof a.what !== "string" || !a.what.trim()) continue
      asks.push({
        what: a.what.trim(),
        from: typeof a.from === "string" && a.from.trim() ? a.from.trim() : undefined,
        to: typeof a.to === "string" && a.to.trim() ? a.to.trim() : undefined,
        due: typeof a.due === "string" && a.due.trim() ? a.due.trim() : undefined,
      })
    }
  }

  const peopleRoles: Record<string, string> = {}
  if (isRecord(parsed.peopleRoles)) {
    for (const [k, v] of Object.entries(parsed.peopleRoles)) {
      if (typeof v === "string" && v.trim()) peopleRoles[k] = v.trim()
    }
  }

  const attachmentNotes: Array<{ name: string; keep: boolean; gist?: string }> = []
  if (Array.isArray(parsed.attachments)) {
    for (const a of parsed.attachments) {
      if (!isRecord(a) || typeof a.name !== "string" || !a.name.trim()) continue
      attachmentNotes.push({
        name: a.name.trim(),
        keep: a.keep !== false,
        gist: typeof a.gist === "string" && a.gist.trim() ? a.gist.trim() : undefined,
      })
    }
  }

  return {
    ...base,
    scope,
    value,
    knowledge: typeof parsed.knowledge === "string" ? parsed.knowledge.trim() : base.knowledge,
    asks: asks.length > 0 ? asks : base.asks,
    peopleRoles: Object.keys(peopleRoles).length > 0 ? peopleRoles : base.peopleRoles,
    attachmentNotes: attachmentNotes.length > 0 ? attachmentNotes : base.attachmentNotes,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : base.reason,
    by,
    updatedAt: new Date().toISOString(),
  }
}

/** Returns the cache file text for editing, with the explanation header added; an empty cache when the file is missing. */
export async function readTriageCacheFileText(projectPath: string): Promise<string> {
  const path = triageCachePath(projectPath)
  const existing = await readFile(path).catch(() => null)
  if (existing !== null) {
    try {
      return ensureCommentHeaderOnRawJson(existing, TRIAGE_CACHE_HEADER).formattedText
    } catch {
      return existing
    }
  }
  return stringifyCommentedJson({}, { defaultHeader: TRIAGE_CACHE_HEADER })
}
