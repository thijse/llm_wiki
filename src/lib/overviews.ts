/**
 * Overview pages (design section 17): which pages an overview uses, the table computed from their
 * frontmatter, and when an overview is out of date. No file access here; the overview builder
 * plugin does the reading and writing.
 */
import type { FrontmatterValue } from "@/lib/frontmatter"

export type DataClass = "public" | "internal" | "restricted"

export interface OverviewSelection {
  types: string[]
  tags: string[]
  folders: string[]
}

export interface OverviewDefinition {
  id: string
  title: string
  description: string
  select: OverviewSelection
  /** Frontmatter fields shown as table columns after the page link. */
  columns: string[]
  sortBy: string
  summary: boolean
  maxRows: number
  /** Index priority, 0 to 100; 50 and above is listed where ingest always sees it. */
  priority: number
}

export interface OverviewPage {
  path: string
  version: string
  frontmatter: Record<string, FrontmatterValue> | null
  body: string
}

export interface StoredOverviewState {
  ruleKey: string
  inputs: Record<string, string>
  status: "current" | "needs-refresh" | "failed"
  refreshedAt?: string
  error?: string
}

/** Pages no overview may use: app-maintained pages, list pages and other overviews. */
const EXCLUDED_PREFIXES = ["wiki/overviews/", "wiki/lists/"]
const EXCLUDED_PAGES = ["wiki/index.md", "wiki/overview.md", "wiki/log.md"]
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const DEFAULT_MAX_ROWS = 200

/** Turns a list, or a comma-separated text, into trimmed strings without empties. */
function stringList(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : []
  return list.map((x) => String(x).trim()).filter(Boolean)
}

/** True for a plain object, not null and not a list. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Reads the definitions file. Broken or duplicate entries are skipped and reported, not fatal. */
export function parseOverviewDefinitions(data: unknown): { definitions: OverviewDefinition[]; problems: string[] } {
  const raw = isRecord(data) && Array.isArray(data.overviews) ? data.overviews : []
  const definitions: OverviewDefinition[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  raw.forEach((item, index) => {
    if (!isRecord(item)) {
      problems.push(`Entry ${index + 1} is not an object`)
      return
    }
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : ""
    if (!ID_RE.test(id)) {
      problems.push(`Entry ${index + 1} needs an "id" made of lowercase letters, digits and dashes`)
      return
    }
    if (seen.has(id)) {
      problems.push(`Overview "${id}" is defined twice; only the first one is used`)
      return
    }
    const sel = isRecord(item.select) ? item.select : {}
    const select: OverviewSelection = {
      types: stringList(sel.types).map((t) => t.toLowerCase()),
      tags: stringList(sel.tags).map((t) => t.toLowerCase()),
      folders: stringList(sel.folders).map((f) => normalizeFolder(f)),
    }
    if (select.types.length === 0 && select.tags.length === 0 && select.folders.length === 0) {
      problems.push(`Overview "${id}" has no selection rule (types, tags or folders); it would use every page`)
      return
    }
    seen.add(id)
    const maxRows = typeof item.maxRows === "number" && item.maxRows >= 1 ? Math.min(Math.floor(item.maxRows), 2000) : DEFAULT_MAX_ROWS
    definitions.push({
      id,
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : id,
      description: typeof item.description === "string" ? item.description.trim() : "",
      select,
      columns: stringList(item.columns).filter((c) => c.toLowerCase() !== "title"),
      sortBy: typeof item.sortBy === "string" && item.sortBy.trim() ? item.sortBy.trim() : "title",
      summary: item.summary === true,
      maxRows,
      priority: typeof item.priority === "number" ? Math.max(0, Math.min(100, Math.round(item.priority))) : 60,
    })
  })
  return { definitions, problems }
}

/** A folder as a lower-case path inside `wiki/` ending in a slash, so it can be compared with page paths. */
function normalizeFolder(folder: string): string {
  const f = folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase()
  return f === "wiki" || f.startsWith("wiki/") ? `${f}/` : `wiki/${f}/`
}

/** True for wiki pages an overview may use; app-maintained pages, lists and other overviews are left out. */
export function isOverviewCandidate(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.startsWith("wiki/")
    && lower.endsWith(".md")
    && !EXCLUDED_PAGES.includes(lower)
    && !EXCLUDED_PREFIXES.some((p) => lower.startsWith(p))
}

/** The values of a front matter field as a list of strings, whether it holds one value or a list. */
function fieldValues(fm: Record<string, FrontmatterValue> | null, field: string): string[] {
  const v = fm?.[field]
  return (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => String(x).trim()).filter(Boolean)
}

/** All criteria that are given must hold; within one criterion any listed value is enough. */
export function matchesOverview(def: OverviewDefinition, page: Pick<OverviewPage, "path" | "frontmatter">): boolean {
  if (!isOverviewCandidate(page.path)) return false
  const { types, tags, folders } = def.select
  const lower = page.path.toLowerCase()
  if (folders.length > 0 && !folders.some((f) => lower.startsWith(f))) return false
  if (types.length > 0) {
    const pageTypes = fieldValues(page.frontmatter, "type").map((t) => t.toLowerCase())
    if (!pageTypes.some((t) => types.includes(t))) return false
  }
  if (tags.length > 0) {
    const pageTags = fieldValues(page.frontmatter, "tags").map((t) => t.toLowerCase().replace(/^#/, ""))
    if (!pageTags.some((t) => tags.includes(t))) return false
  }
  return true
}

/** Changes whenever the definition changes in a way that changes the page. */
export function overviewRuleKey(def: OverviewDefinition): string {
  return JSON.stringify([def.select, def.columns, def.sortBy, def.summary, def.maxRows, def.title, def.description])
}

/**
 * An overview is current only if its rule is the same and it used exactly the pages that match
 * now, at the same versions. A new matching page makes it out of date too (section 17.3).
 */
export function isOverviewCurrent(
  stored: StoredOverviewState | undefined,
  ruleKey: string,
  inputs: Record<string, string>,
  pageExists: boolean,
): boolean {
  if (!stored || stored.status !== "current" || !pageExists) return false
  return sameInputs(stored, ruleKey, inputs)
}

/** True when the rule and the set of pages with their versions are the same as last time. */
function sameInputs(stored: StoredOverviewState, ruleKey: string, inputs: Record<string, string>): boolean {
  if (stored.ruleKey !== ruleKey) return false
  const before = Object.keys(stored.inputs)
  const now = Object.keys(inputs)
  return before.length === now.length && now.every((p) => stored.inputs[p] === inputs[p])
}

export const FAILED_RETRY_MS = 60 * 60_000

/** A failed refresh is tried again when its pages change, or after an hour. */
export function shouldWaitAfterFailure(
  stored: StoredOverviewState | undefined,
  ruleKey: string,
  inputs: Record<string, string>,
  now: number,
): boolean {
  if (!stored || stored.status !== "failed" || !stored.refreshedAt) return false
  const at = Date.parse(stored.refreshedAt)
  return Number.isFinite(at) && now - at < FAILED_RETRY_MS && sameInputs(stored, ruleKey, inputs)
}

/** The page title from its front matter, else its file name without `.md`. */
export function pageTitle(page: Pick<OverviewPage, "path" | "frontmatter">): string {
  const title = fieldValues(page.frontmatter, "title")[0]
  return title ?? page.path.replace(/^wiki\//i, "").replace(/\.md$/i, "").split("/").pop() ?? page.path
}

/** Makes text safe for one table cell: no line breaks, and `|` escaped so it does not split the cell. */
function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim()
}

/** The lower-case value a page is sorted by: its title, or the chosen front matter field. */
function sortKey(page: OverviewPage, field: string): string {
  return field === "title" ? pageTitle(page).toLowerCase() : fieldValues(page.frontmatter, field).join(", ").toLowerCase()
}

/**
 * The table, computed from frontmatter only. Links have no label: a `|` inside a link would end
 * the table cell. Rows beyond `maxRows` are counted, not hidden silently.
 */
export function buildOverviewTable(def: OverviewDefinition, pages: readonly OverviewPage[]): string {
  if (pages.length === 0) return "_No pages match this overview yet._"
  const sorted = [...pages].sort((a, b) =>
    sortKey(a, def.sortBy).localeCompare(sortKey(b, def.sortBy)) || a.path.localeCompare(b.path),
  )
  const shown = sorted.slice(0, def.maxRows)
  const header = ["Page", "Title", ...def.columns]
  const lines = [
    `| ${header.map(cell).join(" | ")} |`,
    `|${header.map(() => " --- ").join("|")}|`,
    ...shown.map((p) => {
      const link = `[[${p.path.replace(/^wiki\//i, "").replace(/\.md$/i, "")}]]`
      const values = def.columns.map((c) => cell(fieldValues(p.frontmatter, c).join(", ")) || "–")
      return `| ${link} | ${cell(pageTitle(p))} | ${values.join(" | ")} |`
    }),
  ]
  if (sorted.length > shown.length) {
    lines.push("", `_${sorted.length - shown.length} more matching page(s) are not shown (limit ${def.maxRows})._`)
  }
  return lines.join("\n")
}

/** The page's `data_class`; pages without a known value count as internal. */
export function pageDataClass(fm: Record<string, FrontmatterValue> | null): DataClass {
  const v = fieldValues(fm, "data_class")[0]?.toLowerCase()
  return v === "public" || v === "restricted" ? v : "internal"
}

/** The strictest data class among the pages, so a summary never sends restricted text too freely. */
export function highestDataClass(pages: readonly Pick<OverviewPage, "frontmatter">[]): DataClass {
  const classes = pages.map((p) => pageDataClass(p.frontmatter))
  if (classes.includes("restricted")) return "restricted"
  if (classes.includes("internal") || classes.length === 0) return "internal"
  return "public"
}

/** What the narrator model sees: the table and the start of each page, within a size limit. */
export function buildNarratorInput(
  def: OverviewDefinition,
  table: string,
  pages: readonly OverviewPage[],
  options: { maxPages: number; charsPerPage: number },
): string {
  const parts = [
    `Overview: ${def.title}`,
    def.description ? `Purpose: ${def.description}` : "",
    "",
    "Table:",
    table,
    "",
    "Pages:",
  ]
  for (const p of pages.slice(0, options.maxPages)) {
    const body = p.body.replace(/\s+/g, " ").trim().slice(0, options.charsPerPage)
    parts.push(`- ${p.path} (${pageTitle(p)}): ${body}`)
  }
  if (pages.length > options.maxPages) {
    parts.push(`(${pages.length - options.maxPages} more page(s) are in the table but not shown here.)`)
  }
  return parts.filter((line, i) => line !== "" || i > 1).join("\n")
}

/** Model text as a summary section: no code fences, no headings above level 3, a size limit. */
export function cleanNarration(text: string, maxChars = 2500): string {
  const cleaned = text
    .replace(/^```[a-z]*\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .replace(/^#{1,2}\s+/gm, "### ")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars).trimEnd()}…` : cleaned
}
