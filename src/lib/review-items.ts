/**
 * The review items the user decides on, and the rules for changing the list: adding items without
 * duplicates, resolving, dismissing, scoring, and removing pages that were deleted.
 * Each item gets an id from its type and title, so the same review keeps its id after it is created again.
 */
import { normalizeReviewTitle } from "@/lib/review-utils"
import { normalizePath } from "@/lib/path-utils"

export interface ReviewOption {
  label: string
  action: string // identifier for the action
}

export type ReviewTier = "keep" | "maybe" | "drop"

export interface ReviewScore {
  id: string
  score: number
  tier: ReviewTier
  reason: string
}

export interface PeopleCandidateMeta {
  slug: string
  title: string
  relNoExt: string
  clueSummary?: string
  aiGuess?: boolean
  aiConfidence?: number
}

export interface PeopleReviewMeta {
  kind: "disambiguate" | "new-person"
  mention: string
  pagePath?: string
  excerpt?: string
  candidates?: PeopleCandidateMeta[]
  discoveredEmails?: string[]
  aiReason?: string
}

/** A page change an automated author proposed instead of making it; applied only when the user accepts. */
export interface ProposedChange {
  /** Project-relative page path under wiki/. */
  path: string
  action: "write" | "delete"
  content?: string
  /** The page version the proposal was based on; accepting fails if the page changed since. */
  baseVersion?: string
  author: string
  activity?: string
  reason: string
  evidence?: string[]
}

export interface ReviewItem {
  id: string
  type: "contradiction" | "duplicate" | "missing-page" | "confirm" | "suggestion" | "discussion"
  title: string
  description: string
  sourcePath?: string
  affectedPages?: string[]
  searchQueries?: string[]
  options: ReviewOption[]
  resolved: boolean
  resolvedAction?: string
  createdAt: number
  /** AI triage score (0-100) from review-scorer. Optional; absent = unscored. */
  aiScore?: number
  aiTier?: ReviewTier
  aiReason?: string
  /** Subsystem that produced this review item, e.g. `"people-name-resolver"`. */
  origin?: string
  /** Structured payload for interactive resolution in the People review tab. */
  peopleMeta?: PeopleReviewMeta
  /** For proposals: the change to apply when the user accepts. */
  proposedChange?: ProposedChange
}

const LEGACY_AMBIGUOUS_PERSON_RE = /^Ambiguous person mention "([^"]+)" in (.+)$/i
const LEGACY_CREATE_PERSON_RE = /^Create person page:\s*(.+)$/i

/**
 * True when a review item belongs to the People-Name Resolver (including items saved by earlier
 * runs before `origin` / `peopleMeta` existed).
 */
export function isPeopleReviewItem(
  item: Pick<ReviewItem, "origin" | "peopleMeta" | "title" | "options">,
): boolean {
  if (item.origin === "people-name-resolver" || item.peopleMeta !== undefined) return true
  if (LEGACY_AMBIGUOUS_PERSON_RE.test(item.title) || LEGACY_CREATE_PERSON_RE.test(item.title)) {
    return true
  }
  return item.options.some((o) => o.action.startsWith("link:people/"))
}

/** Returns the people details of a review item. For older items without them, it rebuilds them from the title, description and options, or returns null. */
export function extractPeopleReviewMeta(item: ReviewItem): PeopleReviewMeta | null {
  if (item.peopleMeta) return item.peopleMeta

  const amb = LEGACY_AMBIGUOUS_PERSON_RE.exec(item.title)
  if (amb) {
    const mention = amb[1].trim()
    const pagePath = amb[2].trim()
    const excerptMatch = /Excerpt:\s*"([\s\S]*)"$/m.exec(item.description)
    const candidates: PeopleCandidateMeta[] = []
    for (const opt of item.options) {
      if (!opt.action.startsWith("link:")) continue
      const relNoExt = opt.action.slice("link:".length).trim()
      const slug = relNoExt.split("/").pop() ?? relNoExt
      const title = opt.label.replace(/^Link to\s+/i, "").trim() || slug
      candidates.push({ slug, title, relNoExt })
    }
    return {
      kind: "disambiguate",
      mention,
      pagePath,
      excerpt: excerptMatch?.[1],
      candidates,
    }
  }

  const createMatch = LEGACY_CREATE_PERSON_RE.exec(item.title)
  if (createMatch) {
    return {
      kind: "new-person",
      mention: createMatch[1].trim(),
    }
  }

  return null
}

/**
 * Content-derived stable id. The SAME logical review (same type + same
 * normalized title) always gets the SAME id, so it survives ingest
 * regeneration, file moves, and reloads — and an external caller (the
 * resolve API) can target it reliably.
 *
 * Deliberately NOT counter-based (the old `review-N` scheme re-numbered
 * every review whenever the queue rebuilt, discarding resolved state)
 * and deliberately NOT keyed on sourcePath (mutable — a file rename
 * would re-id the review, the exact instability we're removing).
 *
 * "Collision" — two inputs sharing an id — is the intended behaviour:
 * identical content is the same review. Stability is bounded by
 * `normalizeReviewTitle` across LLM regenerations, the same ceiling the
 * previous dedup already accepted.
 */
export function reviewIdFor(item: Pick<ReviewItem, "type" | "title">): string {
  const key = `${item.type}::${normalizeReviewTitle(item.title)}`
  // FNV-1a (32-bit) — small, deterministic, dependency-free.
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `review-${(h >>> 0).toString(16).padStart(8, "0")}`
}

/** Union two optional string arrays, dropping the field when empty. */
export function unionField(a?: string[], b?: string[]): string[] | undefined {
  const merged = Array.from(new Set([...(a ?? []), ...(b ?? [])]))
  return merged.length > 0 ? merged : undefined
}

/** Combines two option lists with one option per action; a later option replaces an earlier one with the same action. */
function mergeOptions(a: ReviewOption[], b: ReviewOption[]): ReviewOption[] {
  const byAction = new Map<string, ReviewOption>()
  for (const option of [...a, ...b]) {
    byAction.set(option.action, option)
  }
  return [...byAction.values()]
}

/**
 * Collapse two items that resolved to the same stable id. resolved
 * wins (if either was resolved, the survivor is), union the array
 * fields, keep the earliest createdAt, prefer a non-empty description.
 */
function mergeReviewItems(a: ReviewItem, b: ReviewItem): ReviewItem {
  const resolved = a.resolved || b.resolved
  const resolvedAction = resolved ? a.resolvedAction ?? b.resolvedAction : undefined
  // A re-ingested copy has no score; keep the scored side's fields together.
  const scored = a.aiScore !== undefined ? a : b
  const origin = b.origin ?? a.origin
  const peopleMeta = b.peopleMeta ?? a.peopleMeta
  return {
    ...a, // a.id is kept; both share it by construction
    resolved,
    resolvedAction,
    description: a.description || b.description,
    sourcePath: a.sourcePath ?? b.sourcePath,
    affectedPages: unionField(a.affectedPages, b.affectedPages),
    searchQueries: unionField(a.searchQueries, b.searchQueries),
    options: mergeOptions(a.options, b.options),
    createdAt: Math.min(a.createdAt, b.createdAt),
    aiScore: scored.aiScore,
    aiTier: scored.aiTier,
    aiReason: scored.aiReason,
    ...(origin !== undefined ? { origin } : {}),
    ...(peopleMeta !== undefined ? { peopleMeta } : {}),
  }
}

/** Gives every item its content-based id and merges items that end up with the same id. */
export function normalizeReviewItems(items: ReviewItem[]): ReviewItem[] {
  const byId = new Map<string, ReviewItem>()
  for (const raw of items) {
    const remapped: ReviewItem = { ...raw, id: reviewIdFor(raw) }
    const existing = byId.get(remapped.id)
    byId.set(remapped.id, existing ? mergeReviewItems(existing, remapped) : remapped)
  }
  return [...byId.values()]
}

export type NewReviewItem = Omit<ReviewItem, "id" | "resolved" | "createdAt">

/**
 * One change to a project's review list. The app window and the background worker apply the same
 * operations, so their lists cannot drift apart.
 */
export type ReviewOp =
  | { kind: "add"; items: NewReviewItem[] }
  /** Without an action, an already resolved item keeps its old action. */
  | { kind: "resolve"; ids: string[]; action?: string }
  | { kind: "unresolve"; ids: string[] }
  | { kind: "dismiss"; ids: string[] }
  | { kind: "clearResolved" }
  | { kind: "setAiScores"; scores: ReviewScore[] }
  /** Drops deleted wiki pages from `affectedPages`, and items left with no page. */
  | { kind: "prunePages"; projectPath: string; deletedPaths: string[] }

export interface ReviewOpResult {
  items: ReviewItem[]
  /** Requested ids that matched no item (resolve, unresolve, dismiss). */
  notFound: string[]
  changed: boolean
}

/** Adds new items, merging each into an existing item with the same id instead of adding it twice. */
function addReviewItems(current: ReviewItem[], incoming: NewReviewItem[], now: number): ReviewItem[] {
  // Dedup on the content-stable id against ALL existing items, resolved ones included, so a
  // review that comes back during ingest keeps its resolved state; array fields are merged.
  const result = [...current]
  const indexById = new Map<string, number>()
  result.forEach((it, idx) => indexById.set(it.id, idx))
  for (const item of incoming) {
    const id = reviewIdFor(item)
    const existingIdx = indexById.get(id)
    if (existingIdx !== undefined) {
      const old = result[existingIdx]
      result[existingIdx] = {
        ...old, // keeps resolved / resolvedAction / createdAt / id
        description: item.description || old.description,
        sourcePath: item.sourcePath ?? old.sourcePath,
        affectedPages: unionField(old.affectedPages, item.affectedPages),
        searchQueries: unionField(old.searchQueries, item.searchQueries),
        // A newer proposal for the same page replaces the older one while it is still open.
        proposedChange: !old.resolved && item.proposedChange ? item.proposedChange : old.proposedChange,
      }
    } else {
      result.push({ ...item, id, resolved: false, createdAt: now })
      indexById.set(id, result.length - 1)
    }
  }
  return result
}

/** Puts a path in one form for comparing; Windows and network paths are lowercased. */
function pathKey(path: string): string {
  const normalized = normalizePath(path)
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//") ? normalized.toLowerCase() : normalized
}

/** Removes deleted pages from the items' page lists, and drops items whose pages were all deleted. */
function prunePages(items: ReviewItem[], projectPath: string, deletedPaths: string[]): ReviewItem[] {
  const projectKey = pathKey(projectPath)
  const deleted = new Set(deletedPaths.map(pathKey))
  const toAbsolute = (path: string) => {
    const normalized = normalizePath(path)
    if (pathKey(normalized).startsWith(`${projectKey}/`)) return pathKey(normalized)
    return pathKey(`${projectPath}/wiki/${normalized.replace(/^wiki\//i, "")}`)
  }
  return items.flatMap((item) => {
    if (!item.affectedPages?.length) return [item]
    const affectedPages = item.affectedPages.filter((path) => !deleted.has(toAbsolute(path)))
    if (affectedPages.length === item.affectedPages.length) return [item]
    return affectedPages.length > 0 ? [{ ...item, affectedPages }] : []
  })
}

/** Changes the items with the given ids; returning null from `update` removes the item. Also reports ids that were not found. */
function updateByIds(
  items: ReviewItem[],
  ids: string[],
  update: (item: ReviewItem) => ReviewItem | null,
): { items: ReviewItem[]; notFound: string[] } {
  const wanted = new Set(ids)
  const found = new Set<string>()
  const next = items.flatMap((item) => {
    if (!wanted.has(item.id)) return [item]
    found.add(item.id)
    const updated = update(item)
    return updated ? [updated] : []
  })
  return { items: next, notFound: ids.filter((id) => !found.has(id)) }
}

/** Applies one change to the review list. Returns the same list object when nothing changed, and the ids that were not found. */
export function applyReviewOp(items: ReviewItem[], op: ReviewOp, now = Date.now()): ReviewOpResult {
  let next: ReviewItem[]
  let notFound: string[] = []
  switch (op.kind) {
    case "add":
      next = addReviewItems(items, op.items, now)
      break
    case "resolve":
      ;({ items: next, notFound } = updateByIds(items, op.ids, (item) => ({
        ...item,
        resolved: true,
        resolvedAction: op.action ?? item.resolvedAction,
      })))
      break
    case "unresolve":
      ;({ items: next, notFound } = updateByIds(items, op.ids, (item) => {
        const { resolvedAction: _dropped, ...rest } = item
        return { ...rest, resolved: false }
      }))
      break
    case "dismiss":
      ;({ items: next, notFound } = updateByIds(items, op.ids, () => null))
      break
    case "clearResolved":
      next = items.filter((item) => !item.resolved)
      break
    case "setAiScores": {
      const byId = new Map(op.scores.map((score) => [score.id, score]))
      next = items.map((item) => {
        const hit = byId.get(item.id)
        if (!hit || item.aiScore !== undefined) return item
        return { ...item, aiScore: hit.score, aiTier: hit.tier, aiReason: hit.reason }
      })
      break
    }
    case "prunePages":
      next = prunePages(items, op.projectPath, op.deletedPaths)
      break
  }
  const changed = next.length !== items.length || next.some((item, i) => item !== items[i])
  return { items: changed ? next : items, notFound, changed }
}

/** Applies the operations in order; `notFound` collects the ids of all of them. */
export function applyReviewOps(items: ReviewItem[], ops: ReviewOp[], now = Date.now()): ReviewOpResult {
  let current = items
  const notFound: string[] = []
  let changed = false
  for (const op of ops) {
    const result = applyReviewOp(current, op, now)
    current = result.items
    notFound.push(...result.notFound)
    changed ||= result.changed
  }
  return { items: current, notFound, changed }
}
