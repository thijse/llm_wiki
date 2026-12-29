/**
 * Entries that plugins register for `index.md` and `overview.md` (design section 17.4). Plugins do
 * not write those pages; the worker places their entries in two sections it owns:
 * the most important near the top, where ingest always sees them, the rest further down.
 */

export interface IndexEntry {
  /** Wiki page, for example `wiki/overviews/models.md`. */
  path: string
  title: string
  description?: string
  /** 0 to 100; 50 and above counts as important. */
  priority: number
}

export type IndexEntryStore = Record<string, IndexEntry[]>

export const MAX_ENTRIES_PER_PLUGIN = 50
export const MAX_TOP_ENTRIES = 15
const IMPORTANT_PRIORITY = 50

const TOP_START = "<!-- index-entries:top:start -->"
const TOP_END = "<!-- index-entries:top:end -->"
const MORE_START = "<!-- index-entries:more:start -->"
const MORE_END = "<!-- index-entries:more:end -->"

/** Squeezes text onto one line, breaks up `]]` so it cannot close a link early, and cuts it to `max` characters. */
function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").replace(/\]\]/g, "] ]").trim().slice(0, max)
}

/** True for a plain object, not null and not a list. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Checks entries from a plugin. Throws on a path outside `wiki/` so a plugin sees its mistake. */
export function parseIndexEntries(raw: unknown): IndexEntry[] {
  if (!Array.isArray(raw)) throw new Error("index.register needs an array of entries")
  if (raw.length > MAX_ENTRIES_PER_PLUGIN) {
    throw new Error(`A plugin may register at most ${MAX_ENTRIES_PER_PLUGIN} index entries`)
  }
  const out: IndexEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== "string" || typeof item.title !== "string") {
      throw new Error("Each index entry needs a path and a title")
    }
    const path = item.path.replace(/\\/g, "/").replace(/^\/+/, "").trim()
    if (
      !path.startsWith("wiki/")
      || !path.toLowerCase().endsWith(".md")
      || path.split("/").some((p) => p === ".." || p === "" || p === ".")
      || ["wiki/index.md", "wiki/overview.md", "wiki/log.md"].includes(path.toLowerCase())
    ) {
      throw new Error(`Index entries must point to a page under wiki/ (got "${item.path}")`)
    }
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    const priority = typeof item.priority === "number" && Number.isFinite(item.priority)
      ? Math.max(0, Math.min(100, Math.round(item.priority)))
      : 0
    const description = typeof item.description === "string" ? oneLine(item.description, 200) : ""
    out.push({
      path,
      title: oneLine(item.title, 120) || path,
      ...(description ? { description } : {}),
      priority,
    })
  }
  return out
}

/**
 * Collects the entries of all plugins for pages that still exist, keeps the highest priority entry per
 * page, and sorts by priority and then by title.
 */
function sortEntries(store: IndexEntryStore, exists: (path: string) => boolean): IndexEntry[] {
  const all = Object.keys(store)
    .sort()
    .flatMap((pluginId) => store[pluginId] ?? [])
    .filter((e) => exists(e.path))
  const unique = new Map<string, IndexEntry>()
  for (const e of all) {
    const key = e.path.toLowerCase()
    const prev = unique.get(key)
    if (!prev || e.priority > prev.priority) unique.set(key, e)
  }
  return [...unique.values()].sort((a, b) => b.priority - a.priority || a.title.localeCompare(b.title))
}

/** One bullet line in `index.md`: a link to the page, its title and, when present, its description. */
function entryLine(e: IndexEntry): string {
  const target = e.path.replace(/^wiki\//i, "").replace(/\.md$/i, "")
  return `- [[${target}]] — ${e.title}${e.description ? `: ${e.description}` : ""}`
}

/** Splits the entries: important ones (at most MAX_TOP_ENTRIES) on top, the rest further down. */
export function splitIndexEntries(
  store: IndexEntryStore,
  exists: (path: string) => boolean,
): { top: IndexEntry[]; more: IndexEntry[] } {
  const sorted = sortEntries(store, exists)
  const top = sorted.filter((e) => e.priority >= IMPORTANT_PRIORITY).slice(0, MAX_TOP_ENTRIES)
  const topPaths = new Set(top.map((e) => e.path))
  return { top, more: sorted.filter((e) => !topPaths.has(e.path)) }
}

/**
 * Replaces the text from the start marker to the end marker with `block`, or removes it when `block` is null.
 * Reports `found: false` and changes nothing when the markers are missing.
 */
function replaceBlock(text: string, start: string, end: string, block: string | null): { text: string; found: boolean } {
  const s = text.indexOf(start)
  const e = text.indexOf(end)
  if (s === -1 || e <= s) return { text, found: false }
  const before = text.slice(0, s)
  const after = text.slice(e + end.length)
  if (block === null) {
    return { text: `${before.replace(/\n+$/, "\n")}${after.replace(/^\n+/, "\n")}`, found: true }
  }
  return { text: `${before}${block}${after}`, found: true }
}

/** Inserts the block right after the page's first `#` heading, or after the front matter when there is no heading. */
function insertAfterHeading(text: string, block: string): string {
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)
  const fmEnd = fm ? fm[0].length : 0
  const heading = /^#\s+[^\n]*\n?/m.exec(text.slice(fmEnd))
  const at = heading ? fmEnd + heading.index + heading[0].length : fmEnd
  const before = text.slice(0, at).replace(/\n*$/, at > 0 ? "\n\n" : "")
  const after = text.slice(at).replace(/^\n+/, "")
  return `${before}${block}\n${after ? `\n${after}` : ""}`
}

/** Inserts the block before the "Recently Updated" heading, or at the end when that heading is missing. */
function insertBeforeRecent(text: string, block: string): string {
  const match = /^## Recently Updated\s*$/m.exec(text)
  if (!match) return `${text.trimEnd()}\n\n${block}\n`
  const before = text.slice(0, match.index).replace(/\n*$/, "\n\n")
  return `${before}${block}\n\n${text.slice(match.index)}`
}

/**
 * Puts the registered entries into `index.md`: important ones right under the heading, the rest
 * before "Recently Updated". Removes a section when it has no entries left. Other text is kept.
 */
export function applyIndexEntries(index: string, entries: { top: IndexEntry[]; more: IndexEntry[] }): string {
  const topBlock = entries.top.length > 0
    ? [TOP_START, "## Overviews and lists", ...entries.top.map(entryLine), TOP_END].join("\n")
    : null
  const moreBlock = entries.more.length > 0
    ? [MORE_START, "## More overviews and lists", ...entries.more.map(entryLine), MORE_END].join("\n")
    : null
  let text = index
  const top = replaceBlock(text, TOP_START, TOP_END, topBlock)
  text = top.found ? top.text : topBlock ? insertAfterHeading(text, topBlock) : text
  const more = replaceBlock(text, MORE_START, MORE_END, moreBlock)
  text = more.found ? more.text : moreBlock ? insertBeforeRecent(text, moreBlock) : text
  return text
}

/** `overview.md` gets only the important entries, right under its heading. */
export function applyOverviewEntries(overview: string, top: IndexEntry[]): string {
  const block = top.length > 0
    ? [TOP_START, "## Overviews and lists", ...top.map(entryLine), TOP_END].join("\n")
    : null
  const replaced = replaceBlock(overview, TOP_START, TOP_END, block)
  if (replaced.found) return replaced.text
  return block ? insertAfterHeading(overview, block) : overview
}
