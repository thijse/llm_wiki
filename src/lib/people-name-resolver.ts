/**
 * People-name resolver librarian (section 15.2):
 * Recognizes full names, initials ("J. Jansen"), email addresses, and partial names ("Jan", "Jansen"),
 * resolves unambiguous matches by rules, asks a light AI model (cached) when multiple candidates
 * remain, leaves low-confidence cases for review, proposes new person pages for recurring unknown
 * full names, and reports counts resolved by rules, by AI, and left for review.
 */
import { createDirectory, listDirectory, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import { generateWithModelRole } from "@/lib/platform-services"
import { reviewIdFor, type ReviewItem } from "@/lib/review-items"
import { reviews, runs, settings } from "@/ports"
import { isRecord } from "@/rpc/params"
import type { FileNode } from "@/types/wiki"

const ALIAS_START = "<!-- people-name-resolver:aliases:start -->"
const ALIAS_END = "<!-- people-name-resolver:aliases:end -->"
const PROMPT_VERSION = "v1"
const AI_CONFIDENCE_THRESHOLD = 75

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
  "planning", "automation", "orchestration", "intelligence", "visualization",
  "detection", "selection", "navigation", "imaging", "brief", "report",
  "demo", "demos", "session", "sessions", "using", "aware", "smart", "active",
  "remote", "weekly", "monthly", "annual", "daily", "copilot", "claude", "gpt",
  "chat", "chats", "board", "sprint", "feature", "story", "task", "tasks",
  "data", "dataset", "datasets", "video", "audio", "speech", "voice",
  "wakeword", "device", "devices", "clinical", "medical", "patent", "invention",
  "standup", "sync", "dry", "run", "check", "group", "one", "two", "three",
  "angle", "mesh", "viewer", "packages", "comparison", "quality", "findings",
  "extensions", "distillation", "prototyping", "roadmap",
  "left", "right", "upper", "lower", "mode", "education", "training", "internal",
  "gateway", "service", "services", "suite", "intelligent", "lab",
  "business", "wire", "area", "experience", "next", "gen", "dual", "stream",
  "single", "shot", "limited", "context", "potentially", "stale", "linter",
  "import", "recall", "canary",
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

const PERSON_LIST_LINE_RE =
  /^(?:[-*]\s+)?(?:\*\*)?(?:invitees|participants|attendees|inventors|authors|presenters|people|cc|to|organizers?)(?:\*\*)?\s*:/i
const PERSON_PRE_CONTEXT_RE =
  /\b(?:with|by|from|to|between|cc|organizer|invitees|participants|attendees|inventors|authors|presenters|owner|lead|contact)\s*:?\s*(?:[A-Z][a-z]+\s+[A-Z][a-z]+\s+and\s+)?$/i
const PERSON_POST_CONTEXT_RE =
  /^(?:\s+(?:and\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s+(?:sent|asked|confirmed|wrote|shared|reported|joined|organized|presented|agreed|noted|replied|reviewed|proposed|discussed|mentioned|said|attended|led)|sent|asked|confirmed|wrote|shared|reported|joined|organized|presented|agreed|noted|replied|reviewed|proposed|discussed|mentioned|said|added|created|updated|requested|assigned|attended|led|explained|suggested|warned|acknowledged|followed)\b|\s*<[a-zA-Z0-9._%+-]+@)/

function capitalizeWord(word: string): string {
  if (!word) return ""
  return word[0].toUpperCase() + word.slice(1)
}

function normalizeAliasDisplay(alias: string): string {
  const m = /^([a-zA-Z])\.\s+(\S+)$/.exec(alias.trim())
  if (m) {
    return `${m[1].toUpperCase()}. ${capitalizeWord(m[2])}`
  }
  return alias.trim()
}

export interface PeopleResolverResult {
  scannedPages: number
  updatedPages: number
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
  initials: string
  aliases: Set<string>
  emails: Set<string>
  sources: Set<string>
  shortBio: string
  existingContent: string
}

interface CachedAiChoice {
  promptVersion: string
  slug: string
  confidence: number
  reason: string
}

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

function upsertAliasSection(content: string, aliases: readonly string[]): string {
  const unique = Array.from(new Set(aliases.map((a) => a.trim()).filter(Boolean))).sort()
  if (unique.length === 0) return content
  const block = `${ALIAS_START}\nAlso known as: ${unique.join(", ")}\n${ALIAS_END}`
  const sIdx = content.indexOf(ALIAS_START)
  const eIdx = content.indexOf(ALIAS_END)
  if (sIdx !== -1 && eIdx > sIdx) {
    return `${content.slice(0, sIdx)}${block}${content.slice(eIdx + ALIAS_END.length)}`
  }
  return `${content.trimEnd()}\n\n${block}\n`
}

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
    .map(capitalizeWord)
    .join(" ")
  const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
    ? frontmatter.title.trim()
    : headingTitle || fallbackSlugTitle
  const parts = title.split(/\s+/).filter(Boolean)
  const firstName = capitalizeWord(parts[0] ?? "")
  const lastName = parts.length > 1 ? capitalizeWord(parts[parts.length - 1]) : ""
  const initials = firstName && lastName ? `${firstName[0].toUpperCase()}. ${lastName}` : ""

  const aliases = new Set<string>()
  if (initials) aliases.add(initials)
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
    .filter((l) => l.trim() && !l.trim().startsWith("#") && !l.trim().startsWith("<!--"))
    .slice(0, 2)
    .join(" ")
    .slice(0, 200)

  return {
    fullPath,
    relPath,
    relNoExt,
    slug,
    title,
    firstName,
    lastName,
    initials,
    aliases,
    emails,
    sources,
    shortBio,
    existingContent: content,
  }
}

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

async function saveAiCache(projectPath: string, cache: Record<string, CachedAiChoice>): Promise<void> {
  const dir = `${projectPath}/.llm-wiki`
  await createDirectory(dir)
  await writeFileAtomic(`${dir}/people-resolver-cache.json`, `${JSON.stringify(cache, null, 2)}\n`)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Splits a single line into alternating [plainText, protectedSpan] parts so links/code are untouched. */
function replaceOutsideProtectedSpans(
  line: string,
  replacer: (segment: string) => string,
): string {
  const protectedRe = /(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|`[^`]+`|https?:\/\/\S+|<!--[\s\S]*?-->)/g
  let out = ""
  let lastIndex = 0
  for (const match of line.matchAll(protectedRe)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      out += replacer(line.slice(lastIndex, idx))
    }
    out += match[0]
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) {
    out += replacer(line.slice(lastIndex))
  }
  return out
}

function isEligibleContentPage(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  if (!lower.startsWith("wiki/")) return false
  if (lower.startsWith("wiki/people/")) return false
  if (lower.startsWith("wiki/lists/")) return false
  return !["wiki/index.md", "wiki/overview.md", "wiki/log.md"].includes(lower)
}

function scanUnknownPeopleInBody(
  bodyText: string,
  nonPersonTitles: ReadonlySet<string>,
  exactFullMap: ReadonlyMap<string, PersonProfile[]>,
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
        if (words.some((w) => STOP_WORDS.has(w))) continue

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

export async function runPeopleNameResolver(
  projectPath: string,
  options: { signal?: AbortSignal; trigger?: string } = {},
): Promise<PeopleResolverResult> {
  const pp = normalizePath(projectPath)
  const run = runs().start({
    activity: "people-name-resolver",
    projectPath: pp,
    trigger: options.trigger ?? "manual",
    step: "Indexing person pages",
  })

  try {
    const wikiNodes = await listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
    const allFiles = flattenMarkdownFiles(wikiNodes)

    const people: PersonProfile[] = []
    const nonPersonTitles = new Set<string>()
    const contentPages: Array<{ fullPath: string; relPath: string; content: string }> = []

    for (const fullPath of allFiles) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      const content = await readFile(fullPath).catch(() => "")
      if (!content) continue
      const profile = buildPersonProfile(fullPath, pp, content)
      const relPath = getRelativePath(fullPath, pp)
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

    const aiCache = await loadAiCache(pp)
    let aiCacheDirty = false
    const aiAvailable = hasUsableLlm(settings().llmConfig)
    const pendingReviews: ReviewItem[] = []
    const discoveredAliases = new Map<string, Set<string>>()
    const unknownFullNamePages = new Map<string, { pages: Set<string>; hasPersonContext: boolean }>()

    let updatedPages = 0
    let resolvedByRules = 0
    let resolvedByAi = 0
    let leftForReview = 0

    // Exact lookup maps (lowercase -> matching profiles).
    const exactFullMap = new Map<string, PersonProfile[]>()
    const addExact = (key: string, p: PersonProfile) => {
      const k = key.trim().toLowerCase()
      if (!k) return
      const arr = exactFullMap.get(k) ?? []
      if (!arr.includes(p)) arr.push(p)
      exactFullMap.set(k, arr)
    }
    for (const p of people) {
      addExact(p.title, p)
      const nameParts = p.title.split(/\s+/).filter(Boolean)
      if (nameParts.length >= 3) {
        addExact(`${nameParts[0]} ${nameParts[1]}`, p)
        addExact(`${nameParts[0]} ${nameParts[nameParts.length - 1]}`, p)
      }
      for (const alias of p.aliases) addExact(alias, p)
      for (const email of p.emails) {
        addExact(email, p)
        const local = email.split("@")[0]?.replace(/[._-]+/g, " ")
        if (local) addExact(local, p)
      }
    }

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

      const pageSources = new Set<string>(
        Array.isArray(frontmatter?.sources)
          ? frontmatter.sources.map((s) => String(s).trim().toLowerCase())
          : [],
      )
      const coMentionedSlugs = new Set<string>()
      for (const p of people) {
        if (
          page.content.toLowerCase().includes(`[[${p.relNoExt.toLowerCase()}`) ||
          page.content.toLowerCase().includes(p.title.toLowerCase())
        ) {
          coMentionedSlugs.add(p.slug)
        }
      }

      // Collect unknown two-word capitalized names with person-context signals for new-person proposals.
      for (const cand of scanUnknownPeopleInBody(bodyText, nonPersonTitles, exactFullMap)) {
        const entry = unknownFullNamePages.get(cand.name) ?? { pages: new Set<string>(), hasPersonContext: false }
        entry.pages.add(page.relPath)
        entry.hasPersonContext = entry.hasPersonContext || cand.hasPersonContext
        unknownFullNamePages.set(cand.name, entry)
      }

      if (people.length === 0) continue

      const lines = bodyText.split("\n")
      let inFence = false
      let inOwnedComment = false
      const updatedLines: string[] = []

      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (/^(`{3,}|~{3,})/.test(trimmed)) {
          inFence = !inFence
          updatedLines.push(rawLine)
          continue
        }
        if (/<!--\s*[^>]+\s*:start\s*-->/i.test(trimmed)) inOwnedComment = true
        if (inFence || inOwnedComment || trimmed.startsWith("#")) {
          if (/<!--\s*[^>]+\s*:end\s*-->/i.test(trimmed)) inOwnedComment = false
          updatedLines.push(rawLine)
          continue
        }

        let currentLine = rawLine

        // 1. Exact full names, initials ("J. Jansen"), and known emails.
        const exactKeys = Array.from(exactFullMap.keys()).sort((a, b) => b.length - a.length)
        for (const key of exactKeys) {
          const matches = exactFullMap.get(key)
          if (!matches || matches.length !== 1) continue
          const target = matches[0]
          const pattern = new RegExp(`(?<![\\w/])(${escapeRegExp(key)})(?![\\w@])`, "gi")
          currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
            seg.replace(pattern, (found) => {
              resolvedByRules += 1
              coMentionedSlugs.add(target.slug)
              if (/^[A-Za-z]\.\s+\S+/.test(found) || found.includes("@")) {
                const set = discoveredAliases.get(target.slug) ?? new Set(target.aliases)
                set.add(normalizeAliasDisplay(found))
                discoveredAliases.set(target.slug, set)
              }
              return `[[${target.relNoExt}|${found}]]`
            }),
          )
        }

        // 2. Capitalized single-word mentions (first name, surname, or close typo/phonetic match).
        const tokenMatches = Array.from(
          replaceOutsideProtectedSpans(currentLine, (s) => s)
            .matchAll(/\b([A-Z][a-z]{2,24})\b/g),
        )
        const seenTokens = new Set<string>()
        for (const tm of tokenMatches) {
          const word = tm[1]
          const lower = word.toLowerCase()
          if (STOP_WORDS.has(lower) || seenTokens.has(word)) continue
          seenTokens.add(word)

          // Skip if already part of a linked span on this line.
          const unlinkedCheck = new RegExp(`(?<![\\w/])(${escapeRegExp(word)})(?![\\w])`)
          let hasUnlinked = false
          replaceOutsideProtectedSpans(currentLine, (seg) => {
            if (unlinkedCheck.test(seg)) hasUnlinked = true
            return seg
          })
          if (!hasUnlinked) continue

          const candidates = people.filter((p) => {
            const fnLower = p.firstName.toLowerCase()
            const lnLower = p.lastName.toLowerCase()
            if (fnLower === lower || lnLower === lower) return true
            if (
              lower.length >= 5 &&
              lnLower.length >= 5 &&
              editDistance(lower, lnLower) <= 2 &&
              (editDistance(lower, lnLower) <= 1 ||
                (phoneticKey(lnLower).length >= 3 && phoneticKey(lower) === phoneticKey(lnLower)))
            ) {
              return true
            }
            return false
          })

          if (candidates.length === 0) continue

          // Narrow candidates by page context (co-mentioned on page or shared source).
          let narrowed = candidates
          if (candidates.length > 1) {
            const byContext = candidates.filter(
              (c) =>
                coMentionedSlugs.has(c.slug) ||
                Array.from(pageSources).some((s) => c.sources.has(s)),
            )
            if (byContext.length === 1) {
              narrowed = byContext
            }
          }

          if (narrowed.length === 1) {
            const chosen = narrowed[0]
            const wordRe = new RegExp(`(?<![\\w/])(${escapeRegExp(word)})(?![\\w])`, "g")
            currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
              seg.replace(wordRe, (found) => {
                resolvedByRules += 1
                coMentionedSlugs.add(chosen.slug)
                return `[[${chosen.relNoExt}|${found}]]`
              }),
            )
            continue
          }

          // Multiple candidates remain: check AI cache or ask light model.
          const cacheKey = `${PROMPT_VERSION}::${word}::${page.relPath}::${candidates.map((c) => c.slug).sort().join(",")}`
          let decision = aiCache[cacheKey]
          if (!decision && aiAvailable) {
            try {
              const prompt = [
                `Sentence: "${trimmed}"`,
                `Page: ${page.relPath}`,
                `Ambiguous name mention: "${word}"`,
                "Candidates:",
                ...candidates.map((c) => `- slug="${c.slug}" (${c.title}): ${c.shortBio || "No summary"}`),
                "",
                'Reply with compact JSON only: {"slug": "<matching slug or unknown>", "confidence": 0-100, "reason": "<short reason>"}',
              ].join("\n")
              const gen = await generateWithModelRole({
                projectPath: pp,
                role: "light",
                systemPrompt: "Disambiguate person mentions in wiki notes using only the provided evidence.",
                userPrompt: prompt,
                signal: options.signal,
                maxTokens: 200,
              })
              const jsonMatch = /\{[\s\S]*\}/.exec(gen.text)
              if (jsonMatch) {
                const parsed: unknown = JSON.parse(jsonMatch[0])
                if (isRecord(parsed) && typeof parsed.slug === "string" && typeof parsed.confidence === "number") {
                  decision = {
                    promptVersion: PROMPT_VERSION,
                    slug: parsed.slug,
                    confidence: parsed.confidence,
                    reason: typeof parsed.reason === "string" ? parsed.reason : "",
                  }
                  aiCache[cacheKey] = decision
                  aiCacheDirty = true
                }
              }
            } catch {
              // Fall through to review queue if model call fails.
            }
          }

          const matchedCandidate = decision && decision.confidence >= AI_CONFIDENCE_THRESHOLD
            ? candidates.find((c) => c.slug === decision.slug)
            : undefined

          if (matchedCandidate) {
            const wordRe = new RegExp(`(?<![\\w/])(${escapeRegExp(word)})(?![\\w])`, "g")
            currentLine = replaceOutsideProtectedSpans(currentLine, (seg) =>
              seg.replace(wordRe, (found) => {
                resolvedByAi += 1
                coMentionedSlugs.add(matchedCandidate.slug)
                return `[[${matchedCandidate.relNoExt}|${found}]]`
              }),
            )
          } else {
            leftForReview += 1
            const title = `Ambiguous person mention "${word}" in ${page.relPath}`
            pendingReviews.push({
              id: reviewIdFor({ type: "confirm", title }),
              type: "confirm",
              title,
              description: `Could refer to: ${candidates.map((c) => c.title).join(", ")}.\nExcerpt: "${trimmed.slice(0, 180)}"`,
              affectedPages: [page.relPath, ...candidates.map((c) => c.relPath)],
              options: [
                ...candidates.map((c) => ({ label: `Link to ${c.title}`, action: `link:${c.relNoExt}` })),
                { label: "Leave unlinked", action: "dismiss" },
              ],
              resolved: false,
              createdAt: Date.now(),
            })
          }
        }

        updatedLines.push(currentLine)
      }

      const nextContent = `${fmHeader}${updatedLines.join("\n")}`
      if (nextContent !== page.content) {
        await withWriteAuthor(
          {
            author: "librarian:people-name-resolver",
            reason: "Linked person mentions to matching person pages",
            run,
          },
          () => writeFile(page.fullPath, nextContent),
        )
        updatedPages += 1
      }
    }

    // Update owned alias sections on person pages when new aliases were observed.
    for (const [slug, aliasSet] of discoveredAliases.entries()) {
      const profile = people.find((p) => p.slug === slug)
      if (!profile || isProtectedFromIngest(profile.existingContent)) continue
      const nextPerson = upsertAliasSection(profile.existingContent, Array.from(aliasSet))
      if (nextPerson !== profile.existingContent) {
        await withWriteAuthor(
          {
            author: "librarian:people-name-resolver",
            reason: "Updated known aliases from resolved mentions",
            run,
          },
          () => writeFile(profile.fullPath, nextPerson),
        )
        updatedPages += 1
      }
    }

    // Propose new person pages for unknown full names appearing across 2+ pages with person-context evidence.
    let proposedNewPeople = 0
    for (const [fullName, info] of unknownFullNamePages.entries()) {
      if (info.pages.size < 2 || !info.hasPersonContext) continue
      proposedNewPeople += 1
      const pageList = Array.from(info.pages).sort()
      const title = `Create person page: ${fullName}`
      pendingReviews.push({
        id: reviewIdFor({ type: "missing-page", title }),
        type: "missing-page",
        title,
        description: `"${fullName}" appears in ${pageList.length} pages (${pageList.slice(0, 5).join(", ")}) without a person page.`,
        affectedPages: pageList,
        options: [
          { label: "Create page", action: "create" },
          { label: "Dismiss", action: "dismiss" },
        ],
        resolved: false,
        createdAt: Date.now(),
      })
    }

    if (aiCacheDirty) {
      await saveAiCache(pp, aiCache)
    }
    if (pendingReviews.length > 0) {
      await reviews().apply(pp, [{ kind: "add", items: pendingReviews }])
    }

    const stats = {
      scanned: contentPages.length,
      updated: updatedPages,
      resolvedByRules,
      resolvedByAi,
      leftForReview,
      proposedNewPeople,
    }
    runs().update(run, { stats })
    runs().finish(run, {
      state: "done",
      step: `Resolved ${resolvedByRules} by rules, ${resolvedByAi} by AI, ${leftForReview} left for review`,
    })

    return {
      scannedPages: contentPages.length,
      updatedPages,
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
