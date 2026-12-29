/**
 * A built-in librarian that adds a "Sources by date" list to wiki pages. For
 * each topic page it finds the source summaries that the page names as its
 * sources or that link to it, and writes them, newest first, between marker
 * comments at the end of the page. Pages that are protected from it are skipped.
 */
import { listDirectory, readFile, writeFile } from "@/commands/fs"
import { basedOn, withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileName, getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import { runs } from "@/ports"
import type { FileNode } from "@/types/wiki"

const SECTION_START = "<!-- source-list-linker:sources:start -->"
const SECTION_END = "<!-- source-list-linker:sources:end -->"
const WIKILINK_RE = /\[\[([^\]|#]+?)(?:#[^\]|]+?)?(?:\|[^\]]+?)?\]\]/g

export interface SourceListLinkerResult {
  scannedPages: number
  updatedPages: number
  skippedProtected: number
}

interface SourceInfo {
  relPath: string
  stem: string
  title: string
  date: string
  kind: string
  linksTo: Set<string>
  sourceNames: string[]
}

/** Returns the sorted paths of all Markdown files in the tree. */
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

/** Takes the date from the first of date, created, clipped or updated, else from a YYYY-MM-DD in the name; empty when there is none. */
function extractDate(fm: Record<string, unknown> | null, name: string): string {
  for (const key of ["date", "created", "clipped", "updated"]) {
    const val = fm?.[key]
    if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
      return val.trim().slice(0, 10)
    }
  }
  const fromName = /\b(\d{4}-\d{2}-\d{2})\b/.exec(name)
  if (fromName) return fromName[1]
  return ""
}

/** Collects every wikilink target in lowercase, both as the full path and as the bare page name. */
function extractWikilinkTargets(content: string): Set<string> {
  const targets = new Set<string>()
  for (const match of content.matchAll(WIKILINK_RE)) {
    const raw = normalizePath(match[1].trim()).replace(/\.md$/i, "").toLowerCase()
    if (!raw) continue
    targets.add(raw)
    targets.add(getFileStem(raw).toLowerCase())
  }
  return targets
}

/** True for topic pages under `wiki/`; source summaries, lists, the index, overview and log are left alone. */
function isEligibleTargetPage(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  if (!lower.startsWith("wiki/")) return false
  if (lower.startsWith("wiki/sources/")) return false
  if (lower.startsWith("wiki/lists/")) return false
  return !["wiki/index.md", "wiki/overview.md", "wiki/log.md"].includes(lower)
}

/** True when the page is protected from ingest, or its `protected_from` names this librarian or all librarians. */
function isProtectedFromLinker(content: string): boolean {
  if (isProtectedFromIngest(content)) return true
  const { frontmatter } = parseFrontmatter(content)
  const raw = frontmatter?.protected_from
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []
  return list.some((entry) => {
    const t = String(entry).trim()
    return t === "librarian:source-list-linker" || t === "librarian:*"
  })
}

/** Replaces the text between the linker's marker comments, or adds the marked section at the end of the page. */
export function upsertSourceListSection(content: string, sectionBody: string): string {
  const block = `${SECTION_START}\n${sectionBody.trim()}\n${SECTION_END}`
  const startIdx = content.indexOf(SECTION_START)
  const endIdx = content.indexOf(SECTION_END)
  if (startIdx !== -1 && endIdx > startIdx) {
    const before = content.slice(0, startIdx)
    const after = content.slice(endIdx + SECTION_END.length)
    return `${before}${block}${after}`
  }
  const trimmed = content.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

/** Updates the sources list on every eligible page and reports the run in the activity list; can be stopped with the signal. */
export async function runSourceListLinker(
  projectPath: string,
  options: { signal?: AbortSignal; trigger?: string } = {},
): Promise<SourceListLinkerResult> {
  const pp = normalizePath(projectPath)
  const run = runs().start({
    activity: "source-list-linker",
    projectPath: pp,
    trigger: options.trigger ?? "manual",
    step: "Scanning wiki pages and sources",
  })

  try {
    const wikiNodes = await listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
    const allWikiFiles = flattenMarkdownFiles(wikiNodes)
    const sourceFiles = allWikiFiles.filter((p) => getRelativePath(p, pp).toLowerCase().startsWith("wiki/sources/"))
    const targetFiles = allWikiFiles.filter((p) => isEligibleTargetPage(getRelativePath(p, pp)))

    const sources: SourceInfo[] = []
    const bySourceKey = new Map<string, SourceInfo>()

    for (const fullPath of sourceFiles) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      const content = await readFile(fullPath).catch(() => "")
      if (!content) continue
      const relPath = getRelativePath(fullPath, pp)
      const stem = getFileStem(relPath)
      const { frontmatter } = parseFrontmatter(content)
      const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : stem
      const kind = typeof frontmatter?.connector === "string" && frontmatter.connector.trim()
        ? frontmatter.connector.trim()
        : typeof frontmatter?.type === "string" && frontmatter.type.trim()
          ? frontmatter.type.trim()
          : "source"
      const date = extractDate(frontmatter, stem)
      const rawSources = Array.isArray(frontmatter?.sources)
        ? frontmatter.sources.map((s) => String(s).trim()).filter(Boolean)
        : []
      const info: SourceInfo = {
        relPath,
        stem,
        title,
        date,
        kind,
        linksTo: extractWikilinkTargets(content),
        sourceNames: rawSources,
      }
      sources.push(info)
      bySourceKey.set(stem.toLowerCase(), info)
      bySourceKey.set(relPath.toLowerCase(), info)
      for (const s of rawSources) {
        bySourceKey.set(normalizePath(s).toLowerCase(), info)
        bySourceKey.set(getFileName(s).toLowerCase(), info)
        bySourceKey.set(getFileStem(s).toLowerCase(), info)
      }
    }

    let updatedPages = 0
    let skippedProtected = 0
    const total = targetFiles.length

    for (let i = 0; i < targetFiles.length; i += 1) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      runs().update(run, {
        step: `Checking ${i + 1} of ${total} pages`,
        progress: { done: i + 1, total },
      })
      const fullPath = targetFiles[i]
      const content = await readFile(fullPath).catch(() => "")
      if (!content) continue
      if (isProtectedFromLinker(content)) {
        skippedProtected += 1
        continue
      }

      const relPath = getRelativePath(fullPath, pp)
      const relNoExt = relPath.replace(/^wiki\//i, "").replace(/\.md$/i, "").toLowerCase()
      const stem = getFileStem(relPath).toLowerCase()
      const { frontmatter } = parseFrontmatter(content)

      const matched = new Map<string, SourceInfo>()
      const fmSources = Array.isArray(frontmatter?.sources) ? frontmatter.sources : []
      for (const entry of fmSources) {
        const key = normalizePath(String(entry).trim()).toLowerCase()
        const hit = bySourceKey.get(key) ?? bySourceKey.get(getFileName(key)) ?? bySourceKey.get(getFileStem(key))
        if (hit) matched.set(hit.relPath, hit)
      }
      for (const src of sources) {
        if (src.linksTo.has(relNoExt) || src.linksTo.has(stem)) {
          matched.set(src.relPath, src)
        }
      }

      if (matched.size === 0) continue

      const sorted = Array.from(matched.values()).sort((a, b) => {
        if (a.date !== b.date) {
          if (!a.date) return 1
          if (!b.date) return -1
          return b.date.localeCompare(a.date)
        }
        return a.title.localeCompare(b.title)
      })

      const lines = sorted.map((s) => {
        const datePrefix = s.date ? `${s.date} — ` : ""
        return `- ${datePrefix}[[sources/${s.stem}|${s.title}]] (${s.kind})`
      })
      const sectionBody = `## Sources by date (${sorted.length})\n\n${lines.join("\n")}`
      const next = upsertSourceListSection(content, sectionBody)
      if (next === content) continue

      await withWriteAuthor(
        {
          author: "librarian:source-list-linker",
          reason: `Updated sources-by-date list (${sorted.length} sources)`,
          evidence: sorted.slice(0, 20).map((s) => s.relPath),
          run,
        },
        () => basedOn(content, () => writeFile(fullPath, next)),
      )
      updatedPages += 1
    }

    runs().update(run, { stats: { scanned: total, updated: updatedPages, skippedProtected } })
    runs().finish(run, {
      state: "done",
      step: updatedPages === 0
        ? `Checked ${total} pages; all source lists are up to date`
        : `Updated ${updatedPages} of ${total} pages`,
    })
    return { scannedPages: total, updatedPages, skippedProtected }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      runs().finish(run, { state: "stopped", step: "Stopped" })
      throw err
    }
    runs().finish(run, {
      state: "failed",
      step: "Source-list linker failed",
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}
