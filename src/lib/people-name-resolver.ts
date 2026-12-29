/**
 * Hybrid deterministic + AI people-name resolver librarian:
 * 1. Indexes canonical `wiki/people/<slug>.md` base files, harvests structured `Name <email>` and
 *    frontmatter `people` clues across `wiki/` and `raw/sources/`, unifies nickname + surname
 *    variants, and generates missing base person pages when grounded by structured evidence.
 * 2. Builds a topic-expertise (TF-IDF + linked concepts/projects) and collaborator co-occurrence
 *    fingerprint for each canonical person, plus a persistent rulebook (`.llm-wiki/people-rules.json`).
 * 3. Runs a two-pass per-page resolver: Pass A anchors full names, initials, emails, and user rules
 *    across the whole page; Pass B resolves partial names and nicknames using page anchors first,
 *    then batched contextual AI disambiguation with topic & collaborator clues, leaving genuinely
 *    ambiguous mentions and ungrounded new-person proposals for the dedicated People review tab.
 */
import { createDirectory, listDirectory, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { basedOn, withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import {
  applyMentionLinkToPageContent,
  areNicknamesEquivalent,
  capitalizeNameToken,
  ensurePersonBasePage,
  loadPeopleResolverConfig,
  loadPeopleRules,
  normalizePersonDisplayName,
  parsePersonNameParts,
  replaceOutsideProtectedSpans,
  ruleIdFor,
  savePeopleResolverConfig,
  savePeopleRules,
  upsertOwnedAliasesBlock,
  type PeopleResolverConfig,
  type PeopleResolverSnapshot,
  type PersonMappingRule,
  type PersonSnapshotSummary,
} from "@/lib/people-rules"
import { generateWithModelRole } from "@/lib/platform-services"
import {
  reviewIdFor,
  type PeopleCandidateMeta,
  type ReviewItem,
} from "@/lib/review-items"
import { reviews, runs, settings, workspace } from "@/ports"
import { isRecord } from "@/rpc/params"
import type { FileNode } from "@/types/wiki"

const PROMPT_VERSION = "v2"

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "this", "that", "monday", "tuesday",
  "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february",
  "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "overview", "summary", "project", "source", "sources",
  "wiki", "notes", "action", "items", "open", "status", "review", "update",
  "table", "section", "version", "page", "pages", "index", "team", "meeting",
  "hey", "hoi", "hi", "hello", "dear", "best", "regards", "thanks", "good",
  "north", "south", "east", "west", "united", "kingdom", "valley", "province", "new",
  "python", "rust", "node", "code", "model", "models", "tool", "tools",
  "system", "systems", "control", "research", "framework", "assessment",
  "planning", "automation", "orchestration", "visualization",
  "detection", "selection", "navigation", "brief", "report",
  "demo", "demos", "session", "sessions", "using", "aware", "smart", "active",
  "remote", "weekly", "monthly", "annual", "daily", "copilot", "claude", "gpt",
  "chat", "chats", "board", "sprint", "feature", "story", "task", "tasks",
  "data", "dataset", "datasets", "video", "audio", "speech", "voice",
  "standup", "sync", "dry", "run", "check", "group", "one", "two", "three",
  "packages", "comparison", "quality", "findings", "extensions", "roadmap",
  "left", "right", "upper", "lower", "mode", "education", "training", "internal",
  "gateway", "service", "services", "business", "area", "experience",
  "next", "limited", "context", "potentially", "stale", "linter", "import",
  "his", "her", "its", "our", "their", "your", "what", "when", "where",
  "which", "while", "who", "whom", "whose", "why", "how", "they", "them",
  "then", "there", "these", "those", "here", "have", "has", "had", "some",
  "same", "each", "both", "most", "more", "many", "much", "only", "also",
  "into", "over", "after", "before", "under", "since", "until", "other",
  "such", "none", "all", "any", "every", "will", "would", "could", "should",
  "may", "might", "must", "can", "shall", "does", "did", "done", "been",
  "being", "were", "was", "are", "not", "but", "yet", "still", "even", "just",
  "very", "well", "back", "down", "out", "off", "above", "below", "across",
  "through", "during", "without", "within", "along", "around", "against",
  "among", "whether", "however", "therefore", "although", "though", "because",
  "unless", "once", "twice",
])

/**
 * Words that can be given names or surnames in English/European languages, but are also common
 * capitalized sentence-starters. When one appears at the very start of a sentence without nearby
 * person context or a page-level anchor for that person, we skip linking it as a bare single word.
 */
const AMBIGUOUS_SENTENCE_START_NAMES = new Set([
  "grant", "mark", "bill", "grace", "art", "ward", "lane", "read", "young",
  "long", "short", "hall", "hill", "wood", "stone", "fields", "parks",
  "brown", "white", "black", "green", "gray", "grey", "king", "major",
  "general", "cross", "bridge", "brook", "ford", "bell", "case", "cash",
  "change", "clear", "close", "post", "power", "price", "rich", "rose",
  "sharp", "swift", "waters", "wells", "winter", "summer", "spring",
  "autumn", "dawn", "hope", "joy", "faith", "max", "rob", "pat", "frank",
])

const PERSON_LIST_LINE_RE =
  /^(?:[-*]\s+)?(?:\*\*)?(?:from|sender|to|cc|bcc|invitees|participants|attendees|inventors|authors|presenters|people|organizers?|contributors?)(?:\*\*)?\s*:/i
const PERSON_PRE_CONTEXT_RE =
  /\b(?:with|by|from|to|between|cc|organizer|invitees|participants|attendees|inventors|authors|presenters|owner|lead|contact|reported\s+by|assigned\s+to|thanks|hi|hello|dear|hey|hoi)\s*:?\s*(?:[A-Z][a-z]+\s+[A-Z][a-z]+\s+and\s+)?$/i
const PERSON_POST_CONTEXT_RE =
  /^(?:\s+(?:and\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s+(?:sent|asked|confirmed|wrote|shared|reported|joined|organized|presented|agreed|noted|replied|reviewed|proposed|discussed|mentioned|said|attended|led)|sent|asked|confirmed|wrote|shared|reported|joined|organized|presented|agreed|noted|replied|reviewed|proposed|discussed|mentioned|said|added|created|updated|requested|assigned|attended|led|explained|suggested|warned|acknowledged|followed)\b|\s*<[a-zA-Z0-9._%+-]+@)/

const NAME_WITH_EMAIL_RE =
  /(?:["']?([A-Z][a-zA-ZÀ-ÿ.'’-]+(?:\s*,\s*[A-Z][a-zA-ZÀ-ÿ.'’-]+|\s+[A-Za-zÀ-ÿ.'’-]+){1,4})(?:\s*\([^)]*\))?["']?)\s*<([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>/g

/** Tidies an alias written as an initial and a name, such as "j. smith" into "J. Smith"; other aliases are only trimmed. */
function normalizeAliasDisplay(alias: string): string {
  const m = /^([a-zA-Z])\.\s+(\S.*)$/.exec(alias.trim())
  if (m) {
    const rest = m[2]
      .split(/\s+/)
      .map((t, i, arr) => (i === arr.length - 1 ? t[0].toUpperCase() + t.slice(1) : capitalizeNameToken(t)))
      .join(" ")
    return `${m[1].toUpperCase()}. ${rest}`
  }
  return alias.trim()
}

export interface PeopleResolverResult {
  scannedPages: number
  updatedPages: number
  createdPersonPages: number
  resolvedByRules: number
  resolvedByAi: number
  leftForReview: number
  proposedNewPeople: number
}

interface PersonProfile {
  fullPath: string
  relPath: string
  relNoExt: string
  slug: string
  title: string
  firstName: string
  lastName: string
  coreSurname: string
  initials: string[]
  alternateFullForms: string[]
  aliases: Set<string>
  emails: Set<string>
  sources: Set<string>
  shortBio: string
  existingContent: string
  topicWeights: Map<string, number>
  topTopics: string[]
  collaborators: Map<string, number>
  topCollaboratorTitles: string[]
}

interface CachedAiChoice {
  promptVersion: string
  slug: string
  confidence: number
  reason: string
}

/** Returns the sorted paths of all markdown files in a file tree, including those in subfolders. */
function flattenMarkdownFiles(nodes: readonly FileNode[]): string[] {
  const out: string[] = []
  const walk = (items: readonly FileNode[]) => {
    for (const item of items) {
      if (item.is_dir) {
        if (item.children) walk(item.children)
      } else if (item.path.toLowerCase().endsWith(".md")) {
        out.push(normalizePath(item.path))
      }
    }
  }
  walk(nodes)
  return out.sort()
}

/** Builds a rough sound-alike key for a name, so spellings such as "Philip" and "Filip" give the same key. */
function phoneticKey(word: string): string {
  const cleaned = word
    .toLowerCase()
    .replace(/ph/g, "f")
    .replace(/sch/g, "sk")
    .replace(/chr/g, "kr")
    .replace(/ck/g, "k")
    .replace(/dt/g, "t")
    .replace(/[vw]/g, "f")
    .replace(/z/g, "s")
    .replace(/[^a-z]/g, "")
  let out = ""
  let prev = ""
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i] === "c" ? "k" : cleaned[i]
    if (i > 0 && "aeiouy".includes(ch)) {
      prev = ch
      continue
    }
    if (i > 0 && ch === "h") continue
    if (ch !== prev) out += ch
    prev = ch
  }
  return out
}

/** Counts the single-letter changes between two words. Words whose lengths differ by more than 2 get 3 at once, as "too different". */
function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 2) return 3
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  const curr = new Array<number>(b.length + 1).fill(0)
  for (let i = 0; i < a.length; i += 1) {
    curr[0] = i + 1
    for (let j = 0; j < b.length; j += 1) {
      const cost = a[i] === b[j] ? 0 : 1
      curr[j + 1] = Math.min(prev[j + 1] + 1, curr[j] + 1, prev[j] + cost)
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]
  }
  return prev[b.length]
}

/** Collects the names listed on "Also known as:" lines of a person page. */
function extractOwnedAliases(content: string): string[] {
  const out: string[] = []
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.toLowerCase().startsWith("also known as:")) {
      const rest = trimmed.slice("also known as:".length)
      for (const part of rest.split(",")) {
        const cleaned = part.trim()
        if (cleaned) out.push(cleaned)
      }
    }
  }
  return out
}

/** Builds the profile of a person from their page: names, aliases, emails and short bio. Returns null if the page is not a person page. */
function buildPersonProfile(fullPath: string, projectPath: string, content: string): PersonProfile | null {
  const relPath = getRelativePath(fullPath, projectPath)
  const { frontmatter, body } = parseFrontmatter(content)
  const isPersonFolder = relPath.toLowerCase().startsWith("wiki/people/")
  const isPersonType = typeof frontmatter?.type === "string" && frontmatter.type.trim().toLowerCase() === "person"
  if (!isPersonFolder && !isPersonType) return null

  const relNoExt = relPath.replace(/^wiki\//i, "").replace(/\.md$/i, "")
  const slug = getFileStem(relPath)
  const headingTitle = body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
  const fallbackSlugTitle = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ")
  const rawTitle = typeof frontmatter?.title === "string" && frontmatter.title.trim()
    ? frontmatter.title.trim()
    : headingTitle || fallbackSlugTitle
  const title = normalizePersonDisplayName(rawTitle) || rawTitle
  const parsedName = parsePersonNameParts(title)

  const aliases = new Set<string>()
  for (const init of parsedName.initials) aliases.add(init)
  const rawAliases = frontmatter?.aliases
  if (Array.isArray(rawAliases)) {
    for (const a of rawAliases) {
      const s = normalizeAliasDisplay(String(a))
      if (s) aliases.add(s)
    }
  } else if (typeof rawAliases === "string" && rawAliases.trim()) {
    aliases.add(normalizeAliasDisplay(rawAliases))
  }
  for (const a of extractOwnedAliases(content)) {
    aliases.add(normalizeAliasDisplay(a))
  }

  const emails = new Set<string>()
  for (const m of content.matchAll(/\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g)) {
    emails.add(m[1].toLowerCase())
  }

  const sources = new Set<string>()
  if (Array.isArray(frontmatter?.sources)) {
    for (const s of frontmatter.sources) {
      sources.add(String(s).trim().toLowerCase())
    }
  }

  const shortBio = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--") && !l.startsWith("!["))
    .slice(0, 3)
    .join(" ")
    .replace(/\*\*Directory:\*\*\s*/i, "")
    .slice(0, 240)

  return {
    fullPath,
    relPath,
    relNoExt,
    slug,
    title,
    firstName: parsedName.firstName,
    lastName: parsedName.lastName,
    coreSurname: parsedName.coreSurname,
    initials: parsedName.initials,
    alternateFullForms: parsedName.alternateFullForms,
    aliases,
    emails,
    sources,
    shortBio,
    existingContent: content,
    topicWeights: new Map(),
    topTopics: [],
    collaborators: new Map(),
    topCollaboratorTitles: [],
  }
}

/** Collects topic words from a text: the names of linked wiki pages that are not people or lists, and longer words that are not common or part of a person's name. */
function extractDomainTerms(
  text: string,
  personNameTokens: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  // Extract linked non-person wiki targets as high-signal topic phrases.
  for (const m of text.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
    const target = m[1].trim().replace(/^wiki\//i, "").toLowerCase()
    if (!target || target.startsWith("people/") || target.startsWith("lists/")) continue
    const topicSlug = target.split("/").pop() ?? target
    if (topicSlug && topicSlug.length >= 3) {
      out.push(topicSlug.replace(/[-_]+/g, " "))
    }
  }
  for (const m of text.toLowerCase().matchAll(/\b([a-z][a-z0-9-]{3,24})\b/g)) {
    const w = m[1]
    if (STOP_WORDS.has(w) || personNameTokens.has(w)) continue
    if (/^\d+$/.test(w)) continue
    out.push(w)
  }
  return out
}

/** Fills in each person's main topics and the colleagues they appear with most, from the pages that mention them. Words that many people share count for less. */
function buildKnowledgeAndCollaborationFingerprints(
  people: PersonProfile[],
  docs: ReadonlyArray<{ relPath: string; content: string }>,
): void {
  if (people.length === 0) return

  const personNameTokens = new Set<string>()
  for (const p of people) {
    for (const part of p.title.toLowerCase().split(/\s+/)) {
      if (part.length >= 2) personNameTokens.add(part)
    }
  }

  const rawTermCountsByPerson = new Map<string, Map<string, number>>()
  for (const p of people) {
    const counts = new Map<string, number>()
    // Seed from the person's own page with a 2x weight boost.
    for (const term of extractDomainTerms(p.existingContent, personNameTokens)) {
      counts.set(term, (counts.get(term) ?? 0) + 2)
    }
    rawTermCountsByPerson.set(p.slug, counts)
  }

  for (const doc of docs) {
    const lower = doc.content.toLowerCase()
    const present: PersonProfile[] = []
    for (const p of people) {
      const hasLink = lower.includes(`[[${p.relNoExt.toLowerCase()}`)
      const hasTitle = p.title.length >= 5 && lower.includes(p.title.toLowerCase())
      const hasEmail = Array.from(p.emails).some((e) => lower.includes(e))
      if (hasLink || hasTitle || hasEmail) {
        present.push(p)
      }
    }
    if (present.length === 0) continue

    // Co-occurrence edges between people on the same page or source.
    for (let i = 0; i < present.length; i += 1) {
      for (let j = i + 1; j < present.length; j += 1) {
        const a = present[i]
        const b = present[j]
        a.collaborators.set(b.slug, (a.collaborators.get(b.slug) ?? 0) + 1)
        b.collaborators.set(a.slug, (b.collaborators.get(a.slug) ?? 0) + 1)
      }
    }

    const terms = extractDomainTerms(doc.content.slice(0, 6_000), personNameTokens)
    const uniqueDocTerms = new Set(terms)
    for (const p of present) {
      const counts = rawTermCountsByPerson.get(p.slug)!
      for (const t of uniqueDocTerms) {
        counts.set(t, (counts.get(t) ?? 0) + 1)
      }
    }
  }

  // Compute IDF across people so shared generic words down-weight and distinctive expertise stands out.
  const docFreq = new Map<string, number>()
  for (const counts of rawTermCountsByPerson.values()) {
    for (const term of counts.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1)
    }
  }

  const bySlug = new Map(people.map((p) => [p.slug, p]))
  const totalPeople = people.length

  for (const p of people) {
    const counts = rawTermCountsByPerson.get(p.slug)!
    const weighted: Array<[string, number]> = []
    for (const [term, tf] of counts.entries()) {
      const df = docFreq.get(term) ?? 1
      // Terms known by almost everyone have near-zero IDF when there are 3+ people.
      const idf = totalPeople >= 3
        ? Math.log((1 + totalPeople) / (1 + df)) + 0.25
        : 1.0
      const score = tf * idf
      p.topicWeights.set(term, score)
      weighted.push([term, score])
    }
    weighted.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    p.topTopics = weighted.slice(0, 10).map(([t]) => t)

    p.topCollaboratorTitles = Array.from(p.collaborators.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([slug]) => bySlug.get(slug)?.title ?? slug)
  }
}

interface HarvestedIdentity {
  displayName: string
  emails: Set<string>
  sources: Set<string>
  groundedCount: number
}

/** Tells whether a text looks like a full person name: two to four capitalised words that are not a known title or common word. */
function isPlausiblePersonFullName(
  name: string,
  nonPersonTitles: ReadonlySet<string>,
  stopWords: ReadonlySet<string>,
): boolean {
  const clean = normalizePersonDisplayName(name)
  if (!clean) return false
  const lower = clean.toLowerCase()
  if (nonPersonTitles.has(lower) || nonPersonTitles.has(lower.replace(/\s+/g, ""))) return false
  const parts = clean.split(/\s+/).filter(Boolean)
  if (parts.length < 2 || parts.length > 4) return false
  if (!/^[A-ZÀ-Ý][a-zà-ÿ'-]{1,22}$/.test(parts[0])) return false
  if (!/^[A-ZÀ-Ý][a-zà-ÿ'-]{1,25}$/.test(parts[parts.length - 1])) return false
  if (parts.some((w) => stopWords.has(w.toLowerCase()))) return false
  return true
}

/** Collects people named in the frontmatter people lists and in "Name <email>" text, merged by email or name, with the pages where each was found. */
function harvestIdentitiesFromSources(
  docs: ReadonlyArray<{ relPath: string; content: string }>,
  nonPersonTitles: ReadonlySet<string>,
  stopWords: ReadonlySet<string>,
): Map<string, HarvestedIdentity> {
  const byKey = new Map<string, HarvestedIdentity>()

  const record = (rawName: string, email: string | null, relPath: string, grounded: boolean) => {
    const cleanName = normalizePersonDisplayName(rawName)
    if (!isPlausiblePersonFullName(cleanName, nonPersonTitles, stopWords)) return
    const normEmail = email ? email.trim().toLowerCase() : ""
    const key = normEmail || cleanName.toLowerCase()
    const existing = byKey.get(key) ?? {
      displayName: cleanName,
      emails: new Set<string>(),
      sources: new Set<string>(),
      groundedCount: 0,
    }
    if (cleanName.length > existing.displayName.length) {
      existing.displayName = cleanName
    }
    if (normEmail) existing.emails.add(normEmail)
    if (!existing.sources.has(relPath)) {
      existing.sources.add(relPath)
      if (grounded) existing.groundedCount += 1
    }
    byKey.set(key, existing)
  }

  for (const doc of docs) {
    const { frontmatter } = parseFrontmatter(doc.content)
    if (Array.isArray(frontmatter?.people)) {
      for (const entry of frontmatter.people) {
        const s = String(entry).trim()
        if (s.includes(" ") && !s.includes("@")) {
          record(s, null, doc.relPath, true)
        }
      }
    }
    for (const m of doc.content.matchAll(NAME_WITH_EMAIL_RE)) {
      record(m[1], m[2], doc.relPath, true)
    }
  }

  return byKey
}

/** Finds the one known person with the same surname and a matching nickname, such as Bob for Robert. Returns null if none or several match. */
function findNicknameSurnameMatch(
  candidateFullName: string,
  people: readonly PersonProfile[],
): PersonProfile | null {
  const parsed = parsePersonNameParts(candidateFullName)
  if (!parsed.firstName || !parsed.coreSurname) return null
  const surnameLower = parsed.coreSurname.toLowerCase()
  const matches = people.filter(
    (p) =>
      (p.coreSurname.toLowerCase() === surnameLower || p.lastName.toLowerCase() === parsed.lastName.toLowerCase()) &&
      areNicknamesEquivalent(parsed.firstName, p.firstName),
  )
  return matches.length === 1 ? matches[0] : null
}

/** Reads the saved model choices for earlier name questions, skipping bad entries. A missing or damaged file gives an empty cache. */
async function loadAiCache(projectPath: string): Promise<Record<string, CachedAiChoice>> {
  try {
    const rawText = await readFile(`${projectPath}/.llm-wiki/people-resolver-cache.json`)
    const parsed: unknown = JSON.parse(rawText)
    if (!isRecord(parsed)) return {}
    const out: Record<string, CachedAiChoice> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (
        isRecord(v) &&
        typeof v.promptVersion === "string" &&
        typeof v.slug === "string" &&
        typeof v.confidence === "number"
      ) {
        out[k] = {
          promptVersion: v.promptVersion,
          slug: v.slug,
          confidence: v.confidence,
          reason: typeof v.reason === "string" ? v.reason : "",
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** Saves the model choices so the same name question is not asked again. */
async function saveAiCache(projectPath: string, cache: Record<string, CachedAiChoice>): Promise<void> {
  const dir = `${projectPath}/.llm-wiki`
  await createDirectory(dir)
  await writeFileAtomic(`${dir}/people-resolver-cache.json`, `${JSON.stringify(cache, null, 2)}\n`)
}

/** Escapes the characters that have a special meaning in a regular expression, so the text is matched as written. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Tells whether names on this page should be linked: wiki pages only, not people pages, lists, the index, the overview or the log. */
function isEligibleContentPage(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  if (!lower.startsWith("wiki/")) return false
  if (lower.startsWith("wiki/people/")) return false
  if (lower.startsWith("wiki/lists/")) return false
  return !["wiki/index.md", "wiki/overview.md", "wiki/log.md"].includes(lower)
}

/** Finds two-word capitalised names in a page that match no known person, skipping code blocks, headings and owned sections. Notes whether nearby words suggest a person. */
function scanUnknownPeopleInBody(
  bodyText: string,
  nonPersonTitles: ReadonlySet<string>,
  exactFullMap: ReadonlyMap<string, PersonProfile[]>,
  stopWords: ReadonlySet<string>,
): Array<{ name: string; hasPersonContext: boolean }> {
  const results = new Map<string, boolean>()
  const twoWordRe = /(?<![A-Z][a-zA-Z-]*\s+)\b([A-Z][a-z]{2,20}\s+[A-Z][a-z]{2,25})\b(?!\s+[A-Z][a-z]{2,})/g
  let inFence = false
  let inOwnedComment = false

  for (const rawLine of bodyText.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (/<!--\s*[^>]+\s*:start\s*-->/i.test(trimmed)) inOwnedComment = true
    if (inFence || inOwnedComment || trimmed.startsWith("#")) {
      if (/<!--\s*[^>]+\s*:end\s*-->/i.test(trimmed)) inOwnedComment = false
      continue
    }
    const isPersonListLine = PERSON_LIST_LINE_RE.test(trimmed)

    replaceOutsideProtectedSpans(rawLine, (segment) => {
      for (const m of segment.matchAll(twoWordRe)) {
        const candidateName = m[1].trim()
        const lowerCandidate = candidateName.toLowerCase()
        const collapsedCandidate = lowerCandidate.replace(/\s+/g, "")
        if (
          exactFullMap.has(lowerCandidate) ||
          nonPersonTitles.has(lowerCandidate) ||
          nonPersonTitles.has(collapsedCandidate)
        ) {
          continue
        }
        const words = lowerCandidate.split(/\s+/)
        if (words.some((w) => stopWords.has(w))) continue

        const startIdx = m.index ?? 0
        const before = segment.slice(Math.max(0, startIdx - 48), startIdx)
        const after = segment.slice(startIdx + m[0].length, startIdx + m[0].length + 64)
        const hasContext =
          isPersonListLine ||
          PERSON_PRE_CONTEXT_RE.test(before) ||
          PERSON_POST_CONTEXT_RE.test(after)
        results.set(candidateName, (results.get(candidateName) ?? false) || hasContext)
      }
      return segment
    })
  }

  return Array.from(results.entries()).map(([name, hasPersonContext]) => ({ name, hasPersonContext }))
}

/** Describes why a known person may be the one meant on a page, from shared topics and colleagues, and gives a score for that. */
function buildCandidateClueSummary(
  candidate: PersonProfile,
  pageTerms: ReadonlySet<string>,
  coMentionedSlugs: ReadonlySet<string>,
  bySlug: ReadonlyMap<string, PersonProfile>,
): { clueLine: string; heuristicScore: number; overlappingTopics: string[]; sharedColleagues: string[] } {
  const overlappingTopics: Array<[string, number]> = []
  for (const term of pageTerms) {
    const w = candidate.topicWeights.get(term)
    if (w !== undefined && w > 0.3) {
      overlappingTopics.push([term, w])
    }
  }
  overlappingTopics.sort((a, b) => b[1] - a[1])
  const topOverlap = overlappingTopics.slice(0, 5).map(([t]) => t)

  const sharedColleagues: string[] = []
  let collabScore = 0
  for (const slug of coMentionedSlugs) {
    if (slug === candidate.slug) continue
    const count = candidate.collaborators.get(slug) ?? 0
    if (count > 0) {
      collabScore += count * 2
      sharedColleagues.push(bySlug.get(slug)?.title ?? slug)
    }
  }

  const topicScore = overlappingTopics.reduce((acc, [, w]) => acc + w, 0)
  const parts: string[] = []
  if (candidate.shortBio) parts.push(candidate.shortBio)
  if (candidate.emails.size > 0) parts.push(`email: ${Array.from(candidate.emails).slice(0, 2).join(", ")}`)
  if (topOverlap.length > 0) parts.push(`page topic overlap: ${topOverlap.join(", ")}`)
  else if (candidate.topTopics.length > 0) parts.push(`known topics: ${candidate.topTopics.slice(0, 5).join(", ")}`)
  if (sharedColleagues.length > 0) parts.push(`collaborates with: ${sharedColleagues.slice(0, 3).join(", ")}`)

  return {
    clueLine: parts.join(" | ") || "No summary yet",
    heuristicScore: topicScore + collabScore,
    overlappingTopics: topOverlap,
    sharedColleagues,
  }
}

/** Runs the people name librarian over the project: links names on pages to person pages, creates person pages where the evidence is clear, and sends unclear cases to review. */
export async function runPeopleNameResolver(
  projectPath: string,
  options: { signal?: AbortSignal; trigger?: string } = {},
): Promise<PeopleResolverResult> {
  const pp = normalizePath(projectPath)
  const run = runs().start({
    activity: "people-name-resolver",
    projectPath: pp,
    trigger: options.trigger ?? "manual",
    step: "Indexing person base pages and source clues",
  })

  try {
    const config = await loadPeopleResolverConfig(pp)
    const savedRules = await loadPeopleRules(pp)

    const [wikiNodes, rawNodes] = await Promise.all([
      listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => []),
      listDirectory(`${pp}/raw/sources`, { includeHidden: false, maxDepth: 6 }).catch(() => []),
    ])
    const allWikiFiles = flattenMarkdownFiles(wikiNodes)
    const allRawFiles = flattenMarkdownFiles(rawNodes)

    const people: PersonProfile[] = []
    const nonPersonTitles = new Set<string>()
    const contentPages: Array<{ fullPath: string; relPath: string; content: string }> = []
    const allFingerprintDocs: Array<{ relPath: string; content: string }> = []

    for (const fullPath of allWikiFiles) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      const content = await readFile(fullPath).catch(() => "")
      if (!content) continue
      const profile = buildPersonProfile(fullPath, pp, content)
      const relPath = getRelativePath(fullPath, pp)
      allFingerprintDocs.push({ relPath, content })
      if (profile) {
        people.push(profile)
      } else {
        const { frontmatter } = parseFrontmatter(content)
        if (typeof frontmatter?.title === "string" && frontmatter.title.trim()) {
          const tLower = frontmatter.title.trim().toLowerCase()
          nonPersonTitles.add(tLower)
          nonPersonTitles.add(tLower.replace(/\s+/g, ""))
        }
        const slugPhrase = getFileStem(relPath).replace(/[-_]+/g, " ").trim().toLowerCase()
        if (slugPhrase) {
          nonPersonTitles.add(slugPhrase)
          nonPersonTitles.add(slugPhrase.replace(/\s+/g, ""))
        }
      }
      if (isEligibleContentPage(relPath) && !isProtectedFromIngest(content)) {
        contentPages.push({ fullPath, relPath, content })
      }
    }

    for (const rawPath of allRawFiles) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      const content = await readFile(rawPath).catch(() => "")
      if (!content) continue
      allFingerprintDocs.push({ relPath: getRelativePath(rawPath, pp), content })
    }

    const effectiveStopWords = new Set<string>([...STOP_WORDS, ...config.extraStopWords])

    // Harvest structured `Name <email>` and frontmatter `people` clues across raw sources and wiki pages.
    const harvested = harvestIdentitiesFromSources(allFingerprintDocs, nonPersonTitles, effectiveStopWords)
    let createdPersonPages = 0
    let updatedPages = 0
    const discoveredAliases = new Map<string, Set<string>>()

    const recordDiscoveredAlias = (profile: PersonProfile, alias: string) => {
      const cleaned = normalizeAliasDisplay(alias)
      if (!cleaned || cleaned.toLowerCase() === profile.title.toLowerCase()) return
      profile.aliases.add(cleaned)
      const set = discoveredAliases.get(profile.slug) ?? new Set(profile.aliases)
      set.add(cleaned)
      discoveredAliases.set(profile.slug, set)
    }

    for (const ident of harvested.values()) {
      // 1. Bind to existing person if email or normalized title or nickname+surname matches uniquely.
      const byEmail = people.filter((p) => Array.from(ident.emails).some((e) => p.emails.has(e)))
      const byTitle = people.filter((p) => p.title.toLowerCase() === ident.displayName.toLowerCase())
      const matched =
        byEmail.length === 1
          ? byEmail[0]
          : byTitle.length === 1
            ? byTitle[0]
            : findNicknameSurnameMatch(ident.displayName, people)

      if (matched) {
        for (const e of ident.emails) matched.emails.add(e)
        if (ident.displayName.toLowerCase() !== matched.title.toLowerCase()) {
          recordDiscoveredAlias(matched, ident.displayName)
        }
        continue
      }

      // 2. Auto-create missing canonical `wiki/people/<slug>.md` base file when grounded by structured metadata.
      if (
        config.autoCreateMode !== "propose-only" &&
        ident.groundedCount >= config.minMentionsForNewPerson &&
        (ident.emails.size > 0 || config.autoCreateMode === "all-recurring")
      ) {
        const created = await ensurePersonBasePage(pp, {
          title: ident.displayName,
          emails: Array.from(ident.emails),
          sources: Array.from(ident.sources),
          writeAuthor: {
            author: "librarian:people-name-resolver",
            reason: `Generated canonical person page for ${ident.displayName} from grounded source headers`,
            run,
          },
        })
        if (created.created) {
          createdPersonPages += 1
          updatedPages += 1
        }
        const freshContent = await readFile(created.fullPath).catch(() => "")
        const freshProfile = freshContent ? buildPersonProfile(created.fullPath, pp, freshContent) : null
        if (freshProfile && !people.some((p) => p.slug === freshProfile.slug)) {
          people.push(freshProfile)
        }
      }
    }

    // Build TF-IDF topic expertise and collaboration co-occurrence profiles for every canonical person.
    buildKnowledgeAndCollaborationFingerprints(people, allFingerprintDocs)

    const bySlug = new Map(people.map((p) => [p.slug, p]))
    const personNameTokens = new Set<string>()
    for (const p of people) {
      for (const part of p.title.toLowerCase().split(/\s+/)) {
        if (part.length >= 2) personNameTokens.add(part)
      }
    }

    // Index user/saved rules: ignores, page-scoped rules, contextual rules, and global aliases.
    const globalIgnored = new Set<string>()
    const pageIgnored = new Map<string, Set<string>>()
    const pageScopedAlias = new Map<string, Map<string, PersonProfile>>()
    const contextualRules: PersonMappingRule[] = []

    for (const rule of savedRules) {
      const mLower = rule.mention.trim().toLowerCase()
      if (rule.kind === "ignore") {
        if (rule.scopePage) {
          const set = pageIgnored.get(rule.scopePage.toLowerCase()) ?? new Set<string>()
          set.add(mLower)
          pageIgnored.set(rule.scopePage.toLowerCase(), set)
        } else {
          globalIgnored.add(mLower)
        }
        continue
      }
      const target = rule.targetSlug ? bySlug.get(rule.targetSlug) : undefined
      if (!target) continue
      if (rule.scopePage) {
        const map = pageScopedAlias.get(rule.scopePage.toLowerCase()) ?? new Map<string, PersonProfile>()
        map.set(mLower, target)
        pageScopedAlias.set(rule.scopePage.toLowerCase(), map)
      } else if (rule.kind === "contextual") {
        contextualRules.push(rule)
      } else if (rule.kind === "alias" && rule.source === "user") {
        target.aliases.add(rule.mention)
      }
    }

    // Exact lookup maps (lowercase -> matching profiles).
    const exactFullMap = new Map<string, PersonProfile[]>()
    const addExact = (key: string, p: PersonProfile) => {
      const k = key.trim().toLowerCase()
      if (!k || globalIgnored.has(k)) return
      const arr = exactFullMap.get(k) ?? []
      if (!arr.includes(p)) arr.push(p)
      exactFullMap.set(k, arr)
    }
    for (const p of people) {
      addExact(p.title, p)
      for (const alt of p.alternateFullForms) addExact(alt, p)
      for (const alias of p.aliases) addExact(alias, p)
      for (const email of p.emails) {
        addExact(email, p)
        const local = email.split("@")[0]
        if (local && /[._-]/.test(local) && local.length >= 5) {
          addExact(local, p)
          addExact(local.replace(/[._-]+/g, " "), p)
        }
      }
    }

    const aiCache = await loadAiCache(pp)
    let aiCacheDirty = false
    const aiAvailable = hasUsableLlm(settings().llmConfig)
    const pendingReviews: ReviewItem[] = []
    const unknownFullNamePages = new Map<string, { pages: Set<string>; hasPersonContext: boolean; emails: Set<string> }>()
    const inducedRules: PersonMappingRule[] = [...savedRules]

    let resolvedByRules = 0
    let resolvedByAi = 0
    let leftForReview = 0

    for (let pageIdx = 0; pageIdx < contentPages.length; pageIdx += 1) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      const page = contentPages[pageIdx]
      runs().update(run, {
        step: `Resolving names (${pageIdx + 1} of ${contentPages.length})`,
        progress: { done: pageIdx + 1, total: contentPages.length },
      })

      const fmMatch = page.content.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)
      const fmHeader = fmMatch?.[0] ?? ""
      const bodyText = page.content.slice(fmHeader.length)
      const { frontmatter } = parseFrontmatter(page.content)
      const pageLowerPath = page.relPath.toLowerCase()
      const ignoredOnPage = pageIgnored.get(pageLowerPath)
      const scopedAliasesOnPage = pageScopedAlias.get(pageLowerPath)

      const pageSources = new Set<string>(
        Array.isArray(frontmatter?.sources)
          ? frontmatter.sources.map((s) => String(s).trim().toLowerCase())
          : [],
      )

      // Pass A1: Pre-scan the entire document (including email headers/signatures at the bottom
      // and frontmatter `people`) so co-mentioned people anchor top-of-page greetings like "Hi Alex,".
      const coMentionedSlugs = new Set<string>()
      const lowerContent = page.content.toLowerCase()
      for (const p of people) {
        if (
          lowerContent.includes(`[[${p.relNoExt.toLowerCase()}`) ||
          lowerContent.includes(p.title.toLowerCase()) ||
          Array.from(p.emails).some((e) => lowerContent.includes(e))
        ) {
          coMentionedSlugs.add(p.slug)
        }
      }
      if (Array.isArray(frontmatter?.people)) {
        for (const fp of frontmatter.people) {
          const s = String(fp).trim().toLowerCase()
          const byFp = bySlug.get(s) ?? exactFullMap.get(s)?.[0]
          if (byFp) coMentionedSlugs.add(byFp.slug)
        }
      }

      // Check unknown two-word names: unify nickname+surname variants deterministically, or collect for new-person check.
      for (const cand of scanUnknownPeopleInBody(bodyText, nonPersonTitles, exactFullMap, effectiveStopWords)) {
        if (globalIgnored.has(cand.name.toLowerCase()) || ignoredOnPage?.has(cand.name.toLowerCase())) {
          continue
        }
        const nickMatch = findNicknameSurnameMatch(cand.name, people)
        if (nickMatch) {
          addExact(cand.name, nickMatch)
          recordDiscoveredAlias(nickMatch, cand.name)
          coMentionedSlugs.add(nickMatch.slug)
          inducedRules.push({
            id: ruleIdFor({ kind: "alias", mention: cand.name }),
            kind: "alias",
            mention: cand.name,
            targetSlug: nickMatch.slug,
            targetRelNoExt: nickMatch.relNoExt,
            source: "deterministic",
            reason: `Nickname and surname match ${nickMatch.title}`,
            updatedAt: Date.now(),
          })
          continue
        }
        const entry = unknownFullNamePages.get(cand.name) ?? {
          pages: new Set<string>(),
          hasPersonContext: false,
          emails: new Set<string>(),
        }
        entry.pages.add(page.relPath)
        entry.hasPersonContext = entry.hasPersonContext || cand.hasPersonContext
        unknownFullNamePages.set(cand.name, entry)
      }

      if (people.length === 0) continue

      const pageTerms = new Set(extractDomainTerms(bodyText, personNameTokens))
      const lines = bodyText.split("\n")

      // Pass A2: Link all unambiguous exact full names, `Last, First`, initials, emails, and page-scoped user rules.
      const exactKeys = Array.from(exactFullMap.keys()).sort((a, b) => b.length - a.length)
      let inFenceA = false
      let inOwnedA = false
      const afterExactLines = lines.map((rawLine) => {
        const trimmed = rawLine.trim()
        if (/^(`{3,}|~{3,})/.test(trimmed)) {
          inFenceA = !inFenceA
          return rawLine
        }
        if (/<!--\s*[^>]+\s*:start\s*-->/i.test(trimmed)) inOwnedA = true
        if (inFenceA || inOwnedA || trimmed.startsWith("#")) {
          if (/<!--\s*[^>]+\s*:end\s*-->/i.test(trimmed)) inOwnedA = false
          return rawLine
        }

        let currentLine = rawLine

        // Apply page-scoped user decisions first.
        if (scopedAliasesOnPage) {
          for (const [mLower, target] of scopedAliasesOnPage.entries()) {
            const pattern = new RegExp(`(?<![\\w/])(${escapeRegExp(mLower)})(?![\\w@])`, "gi")
            currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
              seg.replace(pattern, (found) => {
                resolvedByRules += 1
                coMentionedSlugs.add(target.slug)
                return `[[${target.relNoExt}|${found}]]`
              }),
            )
          }
        }

        for (const key of exactKeys) {
          if (ignoredOnPage?.has(key)) continue
          const matches = exactFullMap.get(key)
          if (!matches || matches.length !== 1) continue
          const target = matches[0]
          const pattern = new RegExp(`(?<![\\w/])(${escapeRegExp(key)})(?![\\w@])`, "gi")
          currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
            seg.replace(pattern, (found) => {
              resolvedByRules += 1
              coMentionedSlugs.add(target.slug)
              if (/^[A-Za-z]\.\s+\S+/.test(found) || found.includes("@")) {
                recordDiscoveredAlias(target, found)
              }
              return `[[${target.relNoExt}|${found}]]`
            }),
          )
        }

        return currentLine
      })

      // Pass B1: Scan remaining partial names, nicknames, and surname typos; resolve deterministically
      // where unambiguous or anchored on the page, and collect multi-candidate mentions for batched AI.
      interface PendingPageToken {
        word: string
        candidates: PersonProfile[]
        lineIndices: number[]
        sampleExcerpt: string
      }
      const pendingByWord = new Map<string, PendingPageToken>()

      let inFenceB = false
      let inOwnedB = false
      const workingLines = [...afterExactLines]

      for (let lineIdx = 0; lineIdx < workingLines.length; lineIdx += 1) {
        const rawLine = workingLines[lineIdx]
        const trimmed = rawLine.trim()
        if (/^(`{3,}|~{3,})/.test(trimmed)) {
          inFenceB = !inFenceB
          continue
        }
        if (/<!--\s*[^>]+\s*:start\s*-->/i.test(trimmed)) inOwnedB = true
        if (inFenceB || inOwnedB || trimmed.startsWith("#")) {
          if (/<!--\s*[^>]+\s*:end\s*-->/i.test(trimmed)) inOwnedB = false
          continue
        }

        let currentLine = rawLine
        const isPersonListLine = PERSON_LIST_LINE_RE.test(trimmed)
        const plainOnly = replaceOutsideProtectedSpans(currentLine, (s) => s)
        const tokenMatches = Array.from(plainOnly.matchAll(/\b([A-Z][a-z]{2,24})\b/g))
        const seenTokens = new Set<string>()

        for (const tm of tokenMatches) {
          const word = tm[1]
          const lower = word.toLowerCase()
          if (
            effectiveStopWords.has(lower) ||
            globalIgnored.has(lower) ||
            ignoredOnPage?.has(lower) ||
            seenTokens.has(word)
          ) {
            continue
          }
          seenTokens.add(word)

          // Verify token is still unlinked outside protected spans.
          const unlinkedCheck = new RegExp(`(?<![\\w/])(${escapeRegExp(word)})(?![\\w])`)
          let hasUnlinked = false
          replaceOutsideProtectedSpans(currentLine, (seg) => {
            if (unlinkedCheck.test(seg)) hasUnlinked = true
            return seg
          })
          if (!hasUnlinked) continue

          const posIdx = tm.index ?? 0
          const before = plainOnly.slice(Math.max(0, posIdx - 48), posIdx)
          const after = plainOnly.slice(posIdx + word.length, posIdx + word.length + 64)
          const atSentenceStart = posIdx === 0 || /[.!?]\s+$/.test(before) || /^[-*>\d.]+\s+$/.test(before)
          const hasLocalPersonContext =
            isPersonListLine ||
            PERSON_PRE_CONTEXT_RE.test(before) ||
            PERSON_POST_CONTEXT_RE.test(after)

          const candidates = people.filter((p) => {
            const fnLower = p.firstName.toLowerCase()
            const lnLower = p.lastName.toLowerCase()
            const coreLower = p.coreSurname.toLowerCase()
            if (fnLower === lower || lnLower === lower || coreLower === lower) return true
            // Diminutive / nickname match (e.g. "Alex" <-> "Alexander", "Bob" <-> "Robert") when anchored or in person context.
            if (
              (hasLocalPersonContext || coMentionedSlugs.has(p.slug)) &&
              areNicknamesEquivalent(lower, fnLower)
            ) {
              return true
            }
            if (
              lower.length >= 5 &&
              coreLower.length >= 5 &&
              editDistance(lower, coreLower) <= 2 &&
              (editDistance(lower, coreLower) <= 1 ||
                (phoneticKey(coreLower).length >= 3 && phoneticKey(lower) === phoneticKey(coreLower)))
            ) {
              return true
            }
            return false
          })

          if (candidates.length === 0) continue

          // Guard common sentence-initial English words ("Mark", "Grant", "Bill", "Brown", etc.).
          if (
            AMBIGUOUS_SENTENCE_START_NAMES.has(lower) &&
            atSentenceStart &&
            !hasLocalPersonContext &&
            !candidates.some((c) => coMentionedSlugs.has(c.slug))
          ) {
            continue
          }

          let narrowed = candidates
          if (candidates.length > 1) {
            // 1. Check same-page anchor (email, full name, or [[people/...]] link elsewhere on this page) or shared source.
            const byPageAnchor = candidates.filter(
              (c) =>
                coMentionedSlugs.has(c.slug) ||
                Array.from(pageSources).some((s) => c.sources.has(s)),
            )
            if (byPageAnchor.length === 1) {
              narrowed = byPageAnchor
            } else {
              // 2. Check learned contextual rules matching collaborators or topics on this page.
              const byCtxRule = contextualRules.find(
                (r) =>
                  r.mention.toLowerCase() === lower &&
                  r.targetSlug &&
                  candidates.some((c) => c.slug === r.targetSlug) &&
                  ((r.requiredCollaborators?.some((col) => coMentionedSlugs.has(col)) ?? false) ||
                    (r.requiredTopics?.some((top) => pageTerms.has(top)) ?? false)),
              )
              if (byCtxRule?.targetSlug) {
                const target = bySlug.get(byCtxRule.targetSlug)
                if (target) narrowed = [target]
              }
            }
          }

          if (narrowed.length === 1) {
            const chosen = narrowed[0]
            const wordRe = new RegExp(`(?<![\\w/])(${escapeRegExp(word)})(?![\\w])`, "g")
            currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
              seg.replace(wordRe, (found) => {
                resolvedByRules += 1
                coMentionedSlugs.add(chosen.slug)
                if (
                  found.toLowerCase() !== chosen.firstName.toLowerCase() &&
                  found.toLowerCase() !== chosen.lastName.toLowerCase() &&
                  found.toLowerCase() !== chosen.coreSurname.toLowerCase()
                ) {
                  recordDiscoveredAlias(chosen, found)
                }
                return `[[${chosen.relNoExt}|${found}]]`
              }),
            )
            workingLines[lineIdx] = currentLine
            continue
          }

          // Multiple candidates remain -> queue for page-level contextual AI disambiguation.
          const prevLine = lineIdx > 0 ? workingLines[lineIdx - 1].trim() : ""
          const nextLine = lineIdx + 1 < workingLines.length ? workingLines[lineIdx + 1].trim() : ""
          const windowExcerpt = [prevLine, trimmed, nextLine]
            .filter((s) => s && !s.startsWith("---"))
            .join(" ")
            .slice(0, 320)

          const existingPending = pendingByWord.get(word)
          if (existingPending) {
            if (!existingPending.lineIndices.includes(lineIdx)) {
              existingPending.lineIndices.push(lineIdx)
            }
          } else {
            pendingByWord.set(word, {
              word,
              candidates,
              lineIndices: [lineIdx],
              sampleExcerpt: windowExcerpt || trimmed.slice(0, 240),
            })
          }
        }
      }

      // Pass B2: Resolve queued ambiguous mentions on this page using cache or contextual AI with full clue cards.
      if (pendingByWord.size > 0) {
        const uncachedItems: PendingPageToken[] = []
        const decisionsByWord = new Map<string, CachedAiChoice>()

        for (const item of pendingByWord.values()) {
          const cacheKey = `${PROMPT_VERSION}::${item.word}::${page.relPath}::${item.candidates.map((c) => c.slug).sort().join(",")}`
          const cached = aiCache[cacheKey]
          if (cached && cached.promptVersion === PROMPT_VERSION) {
            decisionsByWord.set(item.word, cached)
          } else {
            uncachedItems.push(item)
          }
        }

        if (uncachedItems.length > 0 && aiAvailable) {
          const pageTitle = typeof frontmatter?.title === "string" ? frontmatter.title : page.relPath
          const anchoredNames = Array.from(coMentionedSlugs)
            .map((s) => bySlug.get(s)?.title)
            .filter(Boolean)
            .join(", ")

          if (uncachedItems.length === 1) {
            const item = uncachedItems[0]
            const cacheKey = `${PROMPT_VERSION}::${item.word}::${page.relPath}::${item.candidates.map((c) => c.slug).sort().join(",")}`
            try {
              const prompt = [
                `Page: ${page.relPath} ("${pageTitle}")`,
                ...(anchoredNames ? [`Other people on this page: ${anchoredNames}`] : []),
                `Context excerpt: "${item.sampleExcerpt}"`,
                `Ambiguous name mention: "${item.word}"`,
                "Candidates and their wiki clues:",
                ...item.candidates.map((c) => {
                  const clue = buildCandidateClueSummary(c, pageTerms, coMentionedSlugs, bySlug)
                  return `- slug="${c.slug}" (${c.title}): ${clue.clueLine}`
                }),
                "",
                'Reply with compact JSON only: {"slug": "<matching slug or unknown>", "confidence": 0-100, "reason": "<short clue-based reason>"}',
              ].join("\n")

              const gen = await generateWithModelRole({
                projectPath: pp,
                role: "light",
                systemPrompt:
                  "Disambiguate person mentions in wiki notes using contextual clues (topic expertise, co-workers, emails, and role). Choose unknown if evidence is insufficient.",
                userPrompt: prompt,
                signal: options.signal,
                maxTokens: 220,
              })
              const jsonMatch = /\{[\s\S]*\}/.exec(gen.text)
              if (jsonMatch) {
                const parsed: unknown = JSON.parse(jsonMatch[0])
                if (isRecord(parsed) && typeof parsed.slug === "string" && typeof parsed.confidence === "number") {
                  const choice: CachedAiChoice = {
                    promptVersion: PROMPT_VERSION,
                    slug: parsed.slug,
                    confidence: parsed.confidence,
                    reason: typeof parsed.reason === "string" ? parsed.reason : "",
                  }
                  aiCache[cacheKey] = choice
                  aiCacheDirty = true
                  decisionsByWord.set(item.word, choice)
                }
              }
            } catch {
              // Fall through to review queue if model call fails.
            }
          } else {
            // Batch all ambiguous mentions on the same page into a single contextual LLM call.
            try {
              const sections = uncachedItems.map((item, i) => {
                const candLines = item.candidates.map((c) => {
                  const clue = buildCandidateClueSummary(c, pageTerms, coMentionedSlugs, bySlug)
                  return `  - slug="${c.slug}" (${c.title}): ${clue.clueLine}`
                })
                return `${i + 1}. mention="${item.word}"\n   excerpt="${item.sampleExcerpt}"\n${candLines.join("\n")}`
              })
              const prompt = [
                `Page: ${page.relPath} ("${pageTitle}")`,
                ...(anchoredNames ? [`Other people on this page: ${anchoredNames}`] : []),
                "Disambiguate each mention below using topic expertise, collaborators, and sentence clues:",
                ...sections,
                "",
                'Reply with compact JSON only: {"decisions": [{"mention": "<word>", "slug": "<slug or unknown>", "confidence": 0-100, "reason": "<short reason>"}]}',
              ].join("\n")

              const gen = await generateWithModelRole({
                projectPath: pp,
                role: "light",
                systemPrompt:
                  "Disambiguate person mentions in wiki notes using contextual clues (topic expertise, co-workers, emails, and role). Choose unknown if evidence is insufficient.",
                userPrompt: prompt,
                signal: options.signal,
                maxTokens: 500,
              })
              const jsonMatch = /\{[\s\S]*\}/.exec(gen.text)
              if (jsonMatch) {
                const parsed: unknown = JSON.parse(jsonMatch[0])
                if (isRecord(parsed) && Array.isArray(parsed.decisions)) {
                  for (const d of parsed.decisions) {
                    if (!isRecord(d) || typeof d.mention !== "string" || typeof d.slug !== "string" || typeof d.confidence !== "number") {
                      continue
                    }
                    const item = uncachedItems.find((u) => u.word === d.mention)
                    if (!item) continue
                    const cacheKey = `${PROMPT_VERSION}::${item.word}::${page.relPath}::${item.candidates.map((c) => c.slug).sort().join(",")}`
                    const choice: CachedAiChoice = {
                      promptVersion: PROMPT_VERSION,
                      slug: d.slug,
                      confidence: d.confidence,
                      reason: typeof d.reason === "string" ? d.reason : "",
                    }
                    aiCache[cacheKey] = choice
                    aiCacheDirty = true
                    decisionsByWord.set(item.word, choice)
                  }
                } else if (isRecord(parsed) && typeof parsed.slug === "string" && typeof parsed.confidence === "number") {
                  // Fallback if a mock returns single-decision JSON.
                  const first = uncachedItems[0]
                  const cacheKey = `${PROMPT_VERSION}::${first.word}::${page.relPath}::${first.candidates.map((c) => c.slug).sort().join(",")}`
                  const choice: CachedAiChoice = {
                    promptVersion: PROMPT_VERSION,
                    slug: parsed.slug,
                    confidence: parsed.confidence,
                    reason: typeof parsed.reason === "string" ? parsed.reason : "",
                  }
                  aiCache[cacheKey] = choice
                  aiCacheDirty = true
                  decisionsByWord.set(first.word, choice)
                }
              }
            } catch {
              // Fall through to review queue if model call fails.
            }
          }
        }

        for (const item of pendingByWord.values()) {
          const decision = decisionsByWord.get(item.word)
          const matchedCandidate =
            decision && decision.confidence >= config.aiConfidenceThreshold
              ? item.candidates.find((c) => c.slug === decision.slug)
              : undefined

          if (matchedCandidate) {
            const wordRe = new RegExp(`(?<![\\w/])(${escapeRegExp(item.word)})(?![\\w])`, "g")
            for (const idx of item.lineIndices) {
              workingLines[idx] = replaceOutsideProtectedSpans(workingLines[idx], (seg) =>
                seg.replace(wordRe, (found) => {
                  resolvedByAi += 1
                  coMentionedSlugs.add(matchedCandidate.slug)
                  return `[[${matchedCandidate.relNoExt}|${found}]]`
                }),
              )
            }
            // Induce a reusable contextual rule when AI confidence is very high (>= 90) and strong topic overlap exists.
            const clue = buildCandidateClueSummary(matchedCandidate, pageTerms, coMentionedSlugs, bySlug)
            if (decision && decision.confidence >= 90 && clue.overlappingTopics.length >= 2) {
              const ctxRule: PersonMappingRule = {
                id: ruleIdFor({ kind: "contextual", mention: item.word }),
                kind: "contextual",
                mention: item.word,
                targetSlug: matchedCandidate.slug,
                targetRelNoExt: matchedCandidate.relNoExt,
                requiredTopics: clue.overlappingTopics.slice(0, 3),
                source: "ai",
                confidence: decision.confidence,
                reason: decision.reason || `Topic clues: ${clue.overlappingTopics.join(", ")}`,
                updatedAt: Date.now(),
              }
              inducedRules.push(ctxRule)
            }
          } else {
            leftForReview += 1
            const title = `Ambiguous person mention "${item.word}" in ${page.relPath}`
            const candidateMetas: PeopleCandidateMeta[] = item.candidates.map((c) => {
              const clue = buildCandidateClueSummary(c, pageTerms, coMentionedSlugs, bySlug)
              const isAiGuess = Boolean(decision && decision.slug === c.slug)
              return {
                slug: c.slug,
                title: c.title,
                relNoExt: c.relNoExt,
                clueSummary: clue.clueLine,
                ...(isAiGuess ? { aiGuess: true, aiConfidence: decision?.confidence } : {}),
              }
            })
            const aiNote =
              decision && decision.slug !== "unknown" && decision.reason
                ? `\nAI note (${decision.confidence}%): ${decision.reason}`
                : ""
            pendingReviews.push({
              id: reviewIdFor({ type: "confirm", title }),
              type: "confirm",
              origin: "people-name-resolver",
              title,
              description: `Could refer to: ${item.candidates.map((c) => c.title).join(", ")}.\nExcerpt: "${item.sampleExcerpt.slice(0, 200)}"${aiNote}`,
              affectedPages: [page.relPath, ...item.candidates.map((c) => c.relPath)],
              peopleMeta: {
                kind: "disambiguate",
                mention: item.word,
                pagePath: page.relPath,
                excerpt: item.sampleExcerpt.slice(0, 240),
                candidates: candidateMetas,
                ...(decision?.reason ? { aiReason: decision.reason } : {}),
              },
              options: [
                ...item.candidates.map((c) => ({ label: `Link to ${c.title}`, action: `link:${c.relNoExt}` })),
                { label: "Leave unlinked", action: "dismiss" },
              ],
              resolved: false,
              createdAt: Date.now(),
            })
          }
        }
      }

      const nextContent = `${fmHeader}${workingLines.join("\n")}`
      if (nextContent !== page.content) {
        await withWriteAuthor(
          {
            author: "librarian:people-name-resolver",
            reason: "Linked person mentions to matching person pages",
            run,
          },
          () => basedOn(page.content, () => writeFile(page.fullPath, nextContent)),
        )
        updatedPages += 1
      }
    }

    // Update owned alias sections on person pages and record deterministic alias rules.
    for (const [slug, aliasSet] of discoveredAliases.entries()) {
      const profile = bySlug.get(slug)
      if (!profile) continue
      for (const alias of aliasSet) {
        inducedRules.push({
          id: ruleIdFor({ kind: "alias", mention: alias }),
          kind: "alias",
          mention: alias,
          targetSlug: profile.slug,
          targetRelNoExt: profile.relNoExt,
          source: "deterministic",
          reason: `Observed alias for ${profile.title}`,
          updatedAt: Date.now(),
        })
      }
      if (isProtectedFromIngest(profile.existingContent)) continue
      const nextPerson = upsertOwnedAliasesBlock(profile.existingContent, Array.from(aliasSet))
      if (nextPerson !== profile.existingContent) {
        await withWriteAuthor(
          {
            author: "librarian:people-name-resolver",
            reason: "Updated known aliases from resolved mentions",
            run,
          },
          () => basedOn(profile.existingContent, () => writeFile(profile.fullPath, nextPerson)),
        )
        updatedPages += 1
      }
    }

    // Handle recurring unknown full names: auto-create when configured for all-recurring, else propose in People review.
    let proposedNewPeople = 0
    for (const [fullName, info] of unknownFullNamePages.entries()) {
      if (info.pages.size < config.minMentionsForNewPerson || !info.hasPersonContext) continue
      const pageList = Array.from(info.pages).sort()

      if (config.autoCreateMode === "all-recurring") {
        const created = await ensurePersonBasePage(pp, {
          title: fullName,
          sources: pageList,
          writeAuthor: {
            author: "librarian:people-name-resolver",
            reason: `Generated canonical person page for recurring person ${fullName}`,
            run,
          },
        })
        if (created.created) {
          createdPersonPages += 1
          updatedPages += 1
        }
        for (const rel of pageList) {
          const fp = `${pp}/${rel}`
          const current = await readFile(fp).catch(() => "")
          if (!current || isProtectedFromIngest(current)) continue
          const linked = applyMentionLinkToPageContent(current, fullName, created.relNoExt)
          if (linked.replacements > 0) {
            await withWriteAuthor(
              {
                author: "librarian:people-name-resolver",
                reason: `Linked ${fullName} to newly created person page`,
                run,
              },
              () => basedOn(current, () => writeFile(fp, linked.content)),
            )
            resolvedByRules += linked.replacements
          }
        }
        continue
      }

      proposedNewPeople += 1
      const title = `Create person page: ${fullName}`
      pendingReviews.push({
        id: reviewIdFor({ type: "missing-page", title }),
        type: "missing-page",
        origin: "people-name-resolver",
        title,
        description: `"${fullName}" appears in ${pageList.length} pages (${pageList.slice(0, 5).join(", ")}) without a person page.`,
        affectedPages: pageList,
        peopleMeta: {
          kind: "new-person",
          mention: fullName,
          ...(info.emails.size > 0 ? { discoveredEmails: Array.from(info.emails) } : {}),
        },
        options: [
          { label: "Create page", action: "create" },
          { label: "Dismiss", action: "dismiss" },
        ],
        resolved: false,
        createdAt: Date.now(),
      })
    }

    await savePeopleRules(pp, inducedRules)
    if (aiCacheDirty) {
      await saveAiCache(pp, aiCache)
    }
    if (pendingReviews.length > 0) {
      await reviews().apply(pp, [{ kind: "add", items: pendingReviews }])
    }

    const stats = {
      scanned: contentPages.length,
      updated: updatedPages,
      createdPersonPages,
      resolvedByRules,
      resolvedByAi,
      leftForReview,
      proposedNewPeople,
    }
    runs().update(run, { stats })
    const createdNote = createdPersonPages > 0 ? `, ${createdPersonPages} person page(s) created` : ""
    runs().finish(run, {
      state: "done",
      step: `Resolved ${resolvedByRules} by rules, ${resolvedByAi} by AI, ${leftForReview} left for review${createdNote}`,
    })

    return {
      scannedPages: contentPages.length,
      updatedPages,
      createdPersonPages,
      resolvedByRules,
      resolvedByAi,
      leftForReview,
      proposedNewPeople,
    }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      runs().finish(run, { state: "stopped", step: "Stopped" })
      throw err
    }
    const msg = err instanceof Error ? err.message : String(err)
    runs().finish(run, { state: "failed", step: "People-name resolver failed", error: msg })
    throw err
  }
}

/** Returns the resolver settings, the saved rules and a summary of every known person, for the People settings page. */
export async function getPeopleResolverSnapshot(projectPath: string): Promise<PeopleResolverSnapshot> {
  const pp = normalizePath(projectPath)
  const [config, rules, wikiNodes] = await Promise.all([
    loadPeopleResolverConfig(pp),
    loadPeopleRules(pp),
    listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => []),
  ])
  const allFiles = flattenMarkdownFiles(wikiNodes)
  const people: PersonProfile[] = []
  const docs: Array<{ relPath: string; content: string }> = []

  for (const fullPath of allFiles) {
    const content = await readFile(fullPath).catch(() => "")
    if (!content) continue
    const relPath = getRelativePath(fullPath, pp)
    docs.push({ relPath, content })
    const prof = buildPersonProfile(fullPath, pp, content)
    if (prof) people.push(prof)
  }

  buildKnowledgeAndCollaborationFingerprints(people, docs)

  const summaries: PersonSnapshotSummary[] = people
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((p) => ({
      slug: p.slug,
      relPath: p.relPath,
      relNoExt: p.relNoExt,
      title: p.title,
      emails: Array.from(p.emails).sort(),
      aliases: Array.from(p.aliases).sort(),
      expertiseTopics: p.topTopics.slice(0, 6),
      collaborators: p.topCollaboratorTitles.slice(0, 5),
      shortBio: p.shortBio,
    }))

  return { config, people: summaries, rules }
}

export type PeopleReviewDecision =
  | {
      kind: "link"
      reviewId?: string
      mention: string
      targetRelNoExt: string
      pagePaths: string[]
      saveGlobalAlias?: boolean
    }
  | {
      kind: "create-person"
      reviewId?: string
      fullName: string
      emails?: string[]
      pagePaths: string[]
    }
  | {
      kind: "map-to-existing"
      reviewId?: string
      mention: string
      targetRelNoExt: string
      pagePaths: string[]
    }
  | {
      kind: "ignore"
      reviewId?: string
      mention: string
      scopePage?: string
    }
  | {
      kind: "add-alias"
      mention: string
      targetRelNoExt: string
    }
  | {
      kind: "delete-rule"
      ruleId: string
    }

/** Carries out the user's decision on a people review item, such as linking a name, creating a person or ignoring a name, and returns the updated state. */
export async function applyPeopleReviewDecision(
  projectPath: string,
  decision: PeopleReviewDecision,
): Promise<PeopleResolverSnapshot> {
  const pp = normalizePath(projectPath)
  const existingRules = await loadPeopleRules(pp)
  const changedRelPaths: string[] = []
  const userAuthor = {
    author: "user",
    reason: "Confirmed person mapping in People review",
  }

  if (decision.kind === "delete-rule") {
    const filtered = existingRules.filter((r) => r.id !== decision.ruleId)
    await savePeopleRules(pp, filtered)
    return getPeopleResolverSnapshot(pp)
  }

  if (decision.kind === "add-alias") {
    const slug = decision.targetRelNoExt.replace(/^wiki\//i, "").replace(/^people\//i, "").replace(/\.md$/i, "")
    const relNoExt = `people/${slug}`
    const rule: PersonMappingRule = {
      id: ruleIdFor({ kind: "alias", mention: decision.mention }),
      kind: "alias",
      mention: decision.mention.trim(),
      targetSlug: slug,
      targetRelNoExt: relNoExt,
      source: "user",
      reason: "Added manually in People rules",
      updatedAt: Date.now(),
    }
    await savePeopleRules(pp, [...existingRules.filter((r) => r.id !== rule.id), rule])
    const personFull = `${pp}/wiki/${relNoExt}.md`
    const personContent = await readFile(personFull).catch(() => "")
    if (personContent) {
      const updated = upsertOwnedAliasesBlock(personContent, [
        ...extractOwnedAliases(personContent),
        decision.mention.trim(),
      ])
      if (updated !== personContent) {
        await withWriteAuthor(userAuthor, () => writeFile(personFull, updated))
        changedRelPaths.push(`wiki/${relNoExt}.md`)
      }
    }
    if (changedRelPaths.length > 0) {
      await workspace().filesChanged(pp, { bumpDataVersion: true, paths: changedRelPaths })
    }
    return getPeopleResolverSnapshot(pp)
  }

  if (decision.kind === "ignore") {
    const rule: PersonMappingRule = {
      id: ruleIdFor({ kind: "ignore", mention: decision.mention, scopePage: decision.scopePage }),
      kind: "ignore",
      mention: decision.mention.trim(),
      scopePage: decision.scopePage,
      source: "user",
      reason: "Marked as not a person or left unlinked in review",
      updatedAt: Date.now(),
    }
    await savePeopleRules(pp, [...existingRules.filter((r) => r.id !== rule.id), rule])
    if (decision.reviewId) {
      await reviews().apply(pp, [{ kind: "resolve", ids: [decision.reviewId], action: "Left unlinked" }])
    }
    return getPeopleResolverSnapshot(pp)
  }

  if (decision.kind === "create-person") {
    const created = await ensurePersonBasePage(pp, {
      title: decision.fullName,
      emails: decision.emails,
      sources: decision.pagePaths,
      writeAuthor: userAuthor,
    })
    changedRelPaths.push(created.relPath)

    for (const rel of decision.pagePaths) {
      const cleanRel = rel.startsWith("wiki/") ? rel : `wiki/${rel}`
      const full = `${pp}/${cleanRel}`
      const content = await readFile(full).catch(() => "")
      if (!content) continue
      const linked = applyMentionLinkToPageContent(content, decision.fullName, created.relNoExt)
      if (linked.replacements > 0) {
        await withWriteAuthor(userAuthor, () => writeFile(full, linked.content))
        changedRelPaths.push(cleanRel)
      }
    }

    if (decision.reviewId) {
      await reviews().apply(pp, [
        { kind: "resolve", ids: [decision.reviewId], action: `Created ${created.relPath}` },
      ])
    }
    if (changedRelPaths.length > 0) {
      await workspace().filesChanged(pp, { bumpDataVersion: true, paths: changedRelPaths })
    }
    return getPeopleResolverSnapshot(pp)
  }

  // `link` or `map-to-existing`
  const slug = decision.targetRelNoExt.replace(/^wiki\//i, "").replace(/^people\//i, "").replace(/\.md$/i, "")
  const relNoExt = `people/${slug}`
  const isGlobal =
    decision.kind === "map-to-existing" ||
    decision.saveGlobalAlias === true ||
    decision.mention.trim().includes(" ") ||
    decision.mention.includes("@")

  for (const rel of decision.pagePaths) {
    if (rel.toLowerCase().startsWith("wiki/people/")) continue
    const cleanRel = rel.startsWith("wiki/") ? rel : `wiki/${rel}`
    const full = `${pp}/${cleanRel}`
    const content = await readFile(full).catch(() => "")
    if (!content) continue
    const linked = applyMentionLinkToPageContent(content, decision.mention, relNoExt)
    if (linked.replacements > 0) {
      await withWriteAuthor(userAuthor, () => writeFile(full, linked.content))
      changedRelPaths.push(cleanRel)
    }
  }

  const rule: PersonMappingRule = {
    id: ruleIdFor({
      kind: "alias",
      mention: decision.mention,
      scopePage: isGlobal ? undefined : decision.pagePaths[0],
    }),
    kind: "alias",
    mention: decision.mention.trim(),
    targetSlug: slug,
    targetRelNoExt: relNoExt,
    ...(isGlobal ? {} : { scopePage: decision.pagePaths[0] }),
    source: "user",
    reason: isGlobal ? `Mapped "${decision.mention}" to ${relNoExt}` : `Linked on ${decision.pagePaths[0] ?? "page"}`,
    updatedAt: Date.now(),
  }
  await savePeopleRules(pp, [...existingRules.filter((r) => r.id !== rule.id), rule])

  if (isGlobal) {
    const personFull = `${pp}/wiki/${relNoExt}.md`
    const personContent = await readFile(personFull).catch(() => "")
    if (personContent) {
      const updated = upsertOwnedAliasesBlock(personContent, [
        ...extractOwnedAliases(personContent),
        decision.mention.trim(),
      ])
      if (updated !== personContent) {
        await withWriteAuthor(userAuthor, () => writeFile(personFull, updated))
        changedRelPaths.push(`wiki/${relNoExt}.md`)
      }
    }
  }

  if (decision.reviewId) {
    await reviews().apply(pp, [
      { kind: "resolve", ids: [decision.reviewId], action: `Linked to ${relNoExt}` },
    ])
  }
  if (changedRelPaths.length > 0) {
    await workspace().filesChanged(pp, { bumpDataVersion: true, paths: changedRelPaths })
  }
  return getPeopleResolverSnapshot(pp)
}

export { savePeopleResolverConfig, type PeopleResolverConfig, type PeopleResolverSnapshot }

