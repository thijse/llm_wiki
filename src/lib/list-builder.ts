import { createDirectory, listDirectory, readFile, writeFile } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import { runs } from "@/ports"
import type { FileNode } from "@/types/wiki"

const SECTION_START = "<!-- list-builder:inventory:start -->"
const SECTION_END = "<!-- list-builder:inventory:end -->"
const TASK_LINE_RE = /^\s*[-*]\s+\[\s\]\s+(.+?)\s*$/

export interface ListBuilderResult {
  writtenLists: number
  sourceCount: number
  openItemCount: number
  pageCount: number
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
        const kind = typeof frontmatter?.type === "string" && frontmatter.type.trim()
          ? frontmatter.type.trim()
          : "source"
        const list = sourcesByMonth.get(month) ?? []
        list.push({ date, stem, title, kind })
        sourcesByMonth.set(month, list)
      }

      const items: string[] = []
      for (const line of body.split(/\r?\n/)) {
        const m = TASK_LINE_RE.exec(line)
        if (m) items.push(m[1].trim())
      }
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
        () => writeFile(target.path, next),
      )
      writtenLists += 1
    }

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
