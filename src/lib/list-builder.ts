/**
 * The list builder reads every wiki page and writes three overview pages in `wiki/lists/`: all sources by
 * month, all open tasks and questions, and all pages by folder. It also links these pages from `index.md`.
 *
 * It only rewrites the part between its own markers, so text the user adds around it stays. Pages marked
 * as protected from the list builder are not changed.
 */
import { createDirectory, listDirectory, readFile, writeFile } from "@/commands/fs"
import { basedOn, withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { buildActivityRollups, prioritizeHubsInWikiIndex } from "@/lib/hub-maintenance"
import { isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import { runs } from "@/ports"
import type { FileNode } from "@/types/wiki"

const SECTION_START = "<!-- list-builder:inventory:start -->"
const SECTION_END = "<!-- list-builder:inventory:end -->"
const TASK_LINE_RE = /^\s*[-*]\s+\[\s\]\s+(.+?)\s*$/
const INLINE_OPEN_ITEM_RE = /^\s*(?:[-*]\s+)?\*\*Open\s+(?:action|actions|item|items|question|questions):\*\*\s*(.+?)\s*$/i
const OPEN_HEADING_RE = /^(#{2,6})\s+open\s+(?:action|actions|item|items|question|questions)\b/i
const ANY_HEADING_RE = /^(#{1,6})\s+/
const BULLET_OR_NUMBERED_RE = /^\s*(?:[-*]|\d+\.)\s+(?!\[[xX]\])(?:\[\s\]\s+)?(.+?)\s*$/

/**
 * Finds the open items on a page: unchecked task boxes, "**Open action:**" lines, and bullets under an
 * "Open items" or "Open questions" heading. Repeats are left out.
 */
function extractOpenItemsFromBody(body: string): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  const pushItem = (raw: string) => {
    const cleaned = raw.trim()
    if (!cleaned) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    items.push(cleaned)
  }

  let openSectionLevel = 0
  for (const line of body.split(/\r?\n/)) {
    const openHeading = OPEN_HEADING_RE.exec(line.trim())
    if (openHeading) {
      openSectionLevel = openHeading[1].length
      continue
    }
    const anyHeading = ANY_HEADING_RE.exec(line.trim())
    if (anyHeading) {
      if (openSectionLevel > 0 && anyHeading[1].length <= openSectionLevel) {
        openSectionLevel = 0
      }
      continue
    }

    const taskMatch = TASK_LINE_RE.exec(line)
    if (taskMatch) {
      pushItem(taskMatch[1])
      continue
    }
    const inlineMatch = INLINE_OPEN_ITEM_RE.exec(line)
    if (inlineMatch) {
      pushItem(inlineMatch[1])
      continue
    }
    if (openSectionLevel > 0) {
      const bulletMatch = BULLET_OR_NUMBERED_RE.exec(line)
      if (bulletMatch) pushItem(bulletMatch[1])
    }
  }
  return items
}

export interface ListBuilderResult {
  writtenLists: number
  sourceCount: number
  openItemCount: number
  pageCount: number
}

/** The paths of all Markdown files in a folder tree, sorted. */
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

/** A page's date from its front matter or, failing that, from its file name; empty when there is none. */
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

/** True when the page must not be changed by ingest, by the list builder, or by any librarian. */
function isProtectedFromListBuilder(content: string): boolean {
  if (isProtectedFromIngest(content)) return true
  const { frontmatter } = parseFrontmatter(content)
  const raw = frontmatter?.protected_from
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []
  return list.some((entry) => {
    const t = String(entry).trim()
    return t === "librarian:list-builder" || t === "librarian:*"
  })
}

/**
 * Puts the new list between the markers of an existing page, or adds it at the end when the markers are
 * missing. Without an existing page, builds a new page with front matter and a heading.
 */
function buildListPage(title: string, sectionBody: string, existing: string | null): string {
  const block = `${SECTION_START}\n${sectionBody.trim()}\n${SECTION_END}`
  if (existing) {
    const startIdx = existing.indexOf(SECTION_START)
    const endIdx = existing.indexOf(SECTION_END)
    if (startIdx !== -1 && endIdx > startIdx) {
      return `${existing.slice(0, startIdx)}${block}${existing.slice(endIdx + SECTION_END.length)}`
    }
    const trimmed = existing.trimEnd()
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
  }
  return [
    "---",
    "type: index",
    `title: "${title.replace(/"/g, '\\"')}"`,
    "tags: [list, inventory]",
    "---",
    "",
    `# ${title}`,
    "",
    block,
    "",
  ].join("\n")
}

/**
 * Runs the list builder once as a recorded run: reads the pages, writes the list pages that changed,
 * updates `index.md` and the activity summary pages, and returns the counts.
 */
export async function runListBuilder(
  projectPath: string,
  options: { signal?: AbortSignal; trigger?: string } = {},
): Promise<ListBuilderResult> {
  const pp = normalizePath(projectPath)
  const run = runs().start({
    activity: "list-builder",
    projectPath: pp,
    trigger: options.trigger ?? "manual",
    step: "Scanning wiki pages",
  })

  try {
    const wikiNodes = await listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
    const allWikiFiles = flattenMarkdownFiles(wikiNodes)
      .filter((p) => !getRelativePath(p, pp).toLowerCase().startsWith("wiki/lists/"))

    const sourcesByMonth = new Map<string, Array<{ date: string; stem: string; title: string; kind: string }>>()
    const openItemsByPage: Array<{ relNoExt: string; title: string; items: string[] }> = []
    const pagesByFolder = new Map<string, Array<{ relNoExt: string; title: string }>>()

    let sourceCount = 0
    let openItemCount = 0
    const total = allWikiFiles.length

    for (let i = 0; i < allWikiFiles.length; i += 1) {
      if (options.signal?.aborted) throw new DOMException("Stopped", "AbortError")
      runs().update(run, {
        step: `Reading ${i + 1} of ${total} pages`,
        progress: { done: i + 1, total },
      })
      const fullPath = allWikiFiles[i]
      const content = await readFile(fullPath).catch(() => "")
      if (!content) continue

      const relPath = getRelativePath(fullPath, pp)
      const relNoExt = relPath.replace(/^wiki\//i, "").replace(/\.md$/i, "")
      const stem = getFileStem(relPath)
      const { frontmatter, body } = parseFrontmatter(content)
      const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : stem

      const parts = relNoExt.split("/")
      const folder = parts.length > 1 ? parts[0] : "root"
      const folderList = pagesByFolder.get(folder) ?? []
      folderList.push({ relNoExt, title })
      pagesByFolder.set(folder, folderList)

      if (relPath.toLowerCase().startsWith("wiki/sources/")) {
        sourceCount += 1
        const date = extractDate(frontmatter, stem)
        const month = date ? date.slice(0, 7) : "Undated"
        const kind = typeof frontmatter?.connector === "string" && frontmatter.connector.trim()
          ? frontmatter.connector.trim()
          : typeof frontmatter?.type === "string" && frontmatter.type.trim()
            ? frontmatter.type.trim()
            : "source"
        const list = sourcesByMonth.get(month) ?? []
        list.push({ date, stem, title, kind })
        sourcesByMonth.set(month, list)
      }

      const items = extractOpenItemsFromBody(body)
      if (items.length > 0) {
        openItemCount += items.length
        openItemsByPage.push({ relNoExt, title, items })
      }
    }

    const months = Array.from(sourcesByMonth.keys()).sort((a, b) => {
      if (a === "Undated") return 1
      if (b === "Undated") return -1
      return b.localeCompare(a)
    })
    const sourceLines: string[] = [`Total sources: **${sourceCount}**`, ""]
    for (const month of months) {
      const entries = (sourcesByMonth.get(month) ?? []).sort((a, b) =>
        b.date.localeCompare(a.date) || a.title.localeCompare(b.title),
      )
      sourceLines.push(`## ${month} (${entries.length})`, "")
      for (const e of entries) {
        sourceLines.push(`- ${e.date ? `${e.date} — ` : ""}[[sources/${e.stem}|${e.title}]] (${e.kind})`)
      }
      sourceLines.push("")
    }

    const openLines: string[] = [`Total open items: **${openItemCount}**`, ""]
    for (const page of openItemsByPage.sort((a, b) => a.title.localeCompare(b.title))) {
      openLines.push(`## [[${page.relNoExt}|${page.title}]] (${page.items.length})`, "")
      for (const item of page.items) {
        openLines.push(`- [ ] ${item}`)
      }
      openLines.push("")
    }

    const folderNames = Array.from(pagesByFolder.keys()).sort()
    const inventoryLines: string[] = [`Total wiki pages: **${total}**`, ""]
    for (const folder of folderNames) {
      const entries = (pagesByFolder.get(folder) ?? []).sort((a, b) => a.title.localeCompare(b.title))
      inventoryLines.push(`## ${folder} (${entries.length})`, "")
      for (const e of entries) {
        inventoryLines.push(`- [[${e.relNoExt}|${e.title}]]`)
      }
      inventoryLines.push("")
    }

    await createDirectory(`${pp}/wiki/lists`)

    const targets = [
      {
        path: `${pp}/wiki/lists/sources-inventory.md`,
        title: "Sources Inventory",
        body: sourceLines.join("\n"),
        reason: `Updated sources inventory (${sourceCount} sources)`,
      },
      {
        path: `${pp}/wiki/lists/open-items.md`,
        title: "Open Items",
        body: openLines.join("\n"),
        reason: `Updated open items list (${openItemCount} open items)`,
      },
      {
        path: `${pp}/wiki/lists/pages-by-type.md`,
        title: "Pages by Type",
        body: inventoryLines.join("\n"),
        reason: `Updated page inventory (${total} pages)`,
      },
    ]

    let writtenLists = 0
    for (const target of targets) {
      const existing = await readFile(target.path).catch(() => null)
      if (existing && isProtectedFromListBuilder(existing)) continue
      const next = buildListPage(target.title, target.body, existing)
      if (next === existing) continue
      await withWriteAuthor(
        { author: "librarian:list-builder", reason: target.reason, run },
        () => basedOn(existing, () => writeFile(target.path, next)),
      )
      writtenLists += 1
    }

    const indexPath = `${pp}/wiki/index.md`
    const existingIndex = await readFile(indexPath).catch(() => null)
    if (existingIndex && !isProtectedFromListBuilder(existingIndex)) {
      const indexStart = "<!-- list-builder:lists:start -->"
      const indexEnd = "<!-- list-builder:lists:end -->"
      const indexBlock = [
        indexStart,
        "## Inventories",
        `- [[lists/pages-by-type|Pages by Type]] — Directory of ${total} wiki pages grouped by folder`,
        `- [[lists/sources-inventory|Sources Inventory]] — Chronological inventory of ${sourceCount} sources by month`,
        `- [[lists/open-items|Open Items]] — ${openItemCount} open actions, tasks, and questions`,
        indexEnd,
      ].join("\n")
      const normalizedIndex = existingIndex.replace(/\n{3,}/g, "\n\n")
      const sIdx = normalizedIndex.indexOf(indexStart)
      const eIdx = normalizedIndex.indexOf(indexEnd)
      let nextIndex: string
      if (sIdx !== -1 && eIdx > sIdx) {
        nextIndex = `${normalizedIndex.slice(0, sIdx)}${indexBlock}${normalizedIndex.slice(eIdx + indexEnd.length)}`
      } else {
        const headingMatch = /^#\s+[^\r\n]+\r?\n/.exec(normalizedIndex)
        if (headingMatch) {
          const splitAt = headingMatch[0].length
          const rest = normalizedIndex.slice(splitAt).replace(/^\r?\n+/, "")
          nextIndex = `${headingMatch[0]}\n${indexBlock}\n\n${rest}`
        } else {
          nextIndex = `${indexBlock}\n\n${normalizedIndex}`
        }
      }
      if (nextIndex !== existingIndex) {
        await withWriteAuthor(
          { author: "librarian:list-builder", reason: "Linked list inventories in wiki/index.md", run },
          () => basedOn(existingIndex, () => writeFile(indexPath, nextIndex)),
        )
      }
    }

    writtenLists += await buildActivityRollups(pp).catch(() => 0)
    await prioritizeHubsInWikiIndex(pp).catch(() => false)

    runs().update(run, { stats: { writtenLists, sourceCount, openItemCount, pageCount: total } })
    runs().finish(run, {
      state: "done",
      step: writtenLists === 0
        ? "All list pages are up to date"
        : `Updated ${writtenLists} list page(s) (${sourceCount} sources, ${openItemCount} open items)`,
    })
    return { writtenLists, sourceCount, openItemCount, pageCount: total }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      runs().finish(run, { state: "stopped", step: "Stopped" })
      throw err
    }
    runs().finish(run, {
      state: "failed",
      step: "List builder failed",
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}
