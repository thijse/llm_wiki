/**
 * Post-ingest wiki maintenance helpers:
 * 1. Hub-prioritized `wiki/index.md` so top-linked hubs stay at the top of the 32 KB index window.
 * 2. Deterministic weekly & monthly activity rollups (`wiki/lists/weekly-activity.md`, `monthly-activity.md`).
 * 3. Incremental `heavy`-model hub-page review for stale actions, contradictions, or misattributions.
 */
import { createDirectory, listDirectory, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { parseCommentedJson, stringifyCommentedJson } from "@/lib/commented-json"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileStem, getRelativePath, normalizePath } from "@/lib/path-utils"
import { generateWithModelRole } from "@/lib/platform-services"
import { reviews, runs } from "@/ports"
import { isRecord } from "@/rpc/params"
import type { FileNode } from "@/types/wiki"

const HUB_START = "<!-- hub-maintenance:top-hubs:start -->"
const HUB_END = "<!-- hub-maintenance:top-hubs:end -->"
const ROLLUP_START = "<!-- hub-maintenance:rollups:start -->"
const ROLLUP_END = "<!-- hub-maintenance:rollups:end -->"

/** Returns the paths of all markdown files in a file tree, including those in subfolders. */
function flattenMarkdown(nodes: readonly FileNode[]): string[] {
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

/** Turns a date such as 2026-01-05 into its ISO week, such as 2026-W02. Returns "unknown" for a date it cannot read. */
function isoWeekKey(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) return "unknown"
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const dayNum = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil((((tmp.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7)
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`
}

/**
 * Counts incoming wikilinks across `wiki/` and keeps the top 25 hub pages
 * listed in an owned section near the top of `wiki/index.md`.
 */
export async function prioritizeHubsInWikiIndex(projectPath: string): Promise<boolean> {
  const pp = normalizePath(projectPath)
  const wikiNodes = await listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
  const wikiFiles = flattenMarkdown(wikiNodes)
  if (wikiFiles.length === 0) return false

  const backlinks = new Map<string, number>()
  const titleByRelNoExt = new Map<string, string>()

  for (const full of wikiFiles) {
    const rel = getRelativePath(full, pp)
    if (rel === "wiki/index.md" || rel === "wiki/overview.md" || rel === "wiki/log.md") continue
    const relNoExt = rel.replace(/^wiki\//, "").replace(/\.md$/i, "")
    const content = await readFile(full).catch(() => "")
    const parsed = parseFrontmatter(content)
    const title = typeof parsed.frontmatter?.title === "string" && parsed.frontmatter.title.trim()
      ? parsed.frontmatter.title.trim()
      : getFileStem(rel)
    titleByRelNoExt.set(relNoExt.toLowerCase(), title)

    for (const match of content.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
      const target = match[1].trim().replace(/^wiki\//i, "").replace(/\.md$/i, "").toLowerCase()
      if (!target || target === relNoExt.toLowerCase()) continue
      backlinks.set(target, (backlinks.get(target) ?? 0) + 1)
    }
  }

  const ranked = Array.from(backlinks.entries())
    .filter(([target]) => titleByRelNoExt.has(target))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 25)
  if (ranked.length === 0) return false

  const indexPath = `${pp}/wiki/index.md`
  const existing = await readFile(indexPath).catch(() => null)
  if (!existing) return false
  const blockLines = [
    HUB_START,
    "## Key Hubs",
    "",
    ...ranked.map(([target, count]) => `- [[${target}]] — ${titleByRelNoExt.get(target)} (${count} links)`),
    HUB_END,
  ]
  const block = blockLines.join("\n")

  let updated: string
  const sIdx = existing.indexOf(HUB_START)
  const eIdx = existing.indexOf(HUB_END)
  if (sIdx !== -1 && eIdx > sIdx) {
    updated = `${existing.slice(0, sIdx)}${block}${existing.slice(eIdx + HUB_END.length)}`
  } else {
    const h1 = /^#\s+[^\n]+/m.exec(existing)
    if (h1 && h1.index !== undefined) {
      const splitAt = h1.index + h1[0].length
      updated = `${existing.slice(0, splitAt)}\n\n${block}\n\n${existing.slice(splitAt).replace(/^\n+/, "")}`
    } else {
      updated = `${block}\n\n${existing.trimStart()}`
    }
  }

  if (updated === existing) return false
  await withWriteAuthor(
    { author: "librarian:list-builder", reason: "Updated hub-prioritized Key Hubs section in wiki/index.md" },
    () => writeFile(indexPath, updated),
  )
  return true
}

/**
 * Deterministically builds `wiki/lists/weekly-activity.md` and `wiki/lists/monthly-activity.md`
 * from dated source files under `raw/sources/`.
 */
export async function buildActivityRollups(projectPath: string): Promise<number> {
  const pp = normalizePath(projectPath)
  const rawNodes = await listDirectory(`${pp}/raw/sources`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
  const rawFiles = flattenMarkdown(rawNodes).filter((full) =>
    getRelativePath(full, pp).startsWith("raw/sources/"),
  )
  if (rawFiles.length === 0) return 0

  interface RollupEntry {
    date: string
    week: string
    month: string
    connector: string
    title: string
    relPath: string
  }

  const entries: RollupEntry[] = []
  for (const full of rawFiles) {
    const rel = getRelativePath(full, pp)
    const content = await readFile(full).catch(() => "")
    const { frontmatter } = parseFrontmatter(content)
    const dateRaw = typeof frontmatter?.date === "string" ? frontmatter.date.trim().slice(0, 10) : ""
    const dateMatch = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)
      ? dateRaw
      : /\b(\d{4}-\d{2}-\d{2})\b/.exec(rel)?.[1] ?? ""
    if (!dateMatch) continue

    const connector = typeof frontmatter?.connector === "string" && frontmatter.connector.trim()
      ? frontmatter.connector.trim()
      : rel.split("/")[2] ?? "source"
    const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : getFileStem(rel)

    entries.push({
      date: dateMatch,
      week: isoWeekKey(dateMatch),
      month: dateMatch.slice(0, 7),
      connector,
      title,
      relPath: rel,
    })
  }

  if (entries.length === 0) return 0
  await createDirectory(`${pp}/wiki/lists`)

  const writeRollupPage = async (
    fileName: string,
    heading: string,
    groupBy: (e: RollupEntry) => string,
  ): Promise<boolean> => {
    const grouped = new Map<string, RollupEntry[]>()
    for (const e of entries) {
      const k = groupBy(e)
      const arr = grouped.get(k) ?? []
      arr.push(e)
      grouped.set(k, arr)
    }
    const keys = Array.from(grouped.keys()).sort((a, b) => b.localeCompare(a))
    const bodyLines: string[] = []
    for (const key of keys.slice(0, 26)) {
      const list = (grouped.get(key) ?? []).sort((a, b) => a.date.localeCompare(b.date))
      const byConnector = new Map<string, number>()
      for (const item of list) {
        byConnector.set(item.connector, (byConnector.get(item.connector) ?? 0) + 1)
      }
      const counts = Array.from(byConnector.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([c, n]) => `${c}: ${n}`)
        .join(", ")
      bodyLines.push(`## ${key} (${list.length} items — ${counts})`, "")
      for (const item of list.slice(0, 40)) {
        bodyLines.push(`- ${item.date} [${item.connector}] ${item.title} (\`${item.relPath}\`)`)
      }
      if (list.length > 40) {
        bodyLines.push(`- ...and ${list.length - 40} more`)
      }
      bodyLines.push("")
    }

    const fullPath = `${pp}/wiki/lists/${fileName}`
    const existing = await readFile(fullPath).catch(() => null)
    const block = `${ROLLUP_START}\n${bodyLines.join("\n").trim()}\n${ROLLUP_END}`
    let next: string
    if (existing) {
      const s = existing.indexOf(ROLLUP_START)
      const e = existing.indexOf(ROLLUP_END)
      next = s !== -1 && e > s
        ? `${existing.slice(0, s)}${block}${existing.slice(e + ROLLUP_END.length)}`
        : `${existing.trimEnd()}\n\n${block}\n`
    } else {
      next = `---\ntype: index\ntitle: "${heading}"\ntags: [list, activity]\n---\n\n# ${heading}\n\n${block}\n`
    }
    if (next === existing) return false
    await withWriteAuthor(
      { author: "librarian:list-builder", reason: `Updated ${heading}` },
      () => writeFile(fullPath, next),
    )
    return true
  }

  let written = 0
  if (await writeRollupPage("weekly-activity.md", "Weekly Activity Journal", (e) => e.week)) written += 1
  if (await writeRollupPage("monthly-activity.md", "Monthly Activity Overview", (e) => e.month)) written += 1
  return written
}

/**
 * Incremental `heavy`-model review of hub pages changed since the last check.
 * Flags stale open actions, conflicting statuses, or misattributions to Review.
 */
/** Runs the hub review as the "hub-review" activity, so it shows on the Activity page. */
export async function runHubReview(
  projectPath: string,
  options: { trigger?: string } = {},
): Promise<{ checked: number; flagged: number }> {
  const run = runs().start({
    activity: "hub-review",
    projectPath: normalizePath(projectPath),
    trigger: options.trigger ?? "manual",
    step: "Checking changed hub pages",
  })
  try {
    const res = await reviewChangedHubPages(projectPath)
    runs().update(run, { stats: { checked: res.checked, flagged: res.flagged } })
    runs().finish(run, {
      state: "done",
      step: res.checked === 0
        ? "No hub pages changed since the last review"
        : `Checked ${res.checked} hub page(s); ${res.flagged} need a look on the Review page`,
    })
    return res
  } catch (err) {
    runs().finish(run, {
      state: "failed",
      step: "Hub review failed",
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

/** Asks the heavy model to check up to five project, organization and person pages changed since their last check, and adds a review item for each problem it finds. */
export async function reviewChangedHubPages(projectPath: string): Promise<{
  checked: number
  flagged: number
}> {
  const pp = normalizePath(projectPath)
  const statePath = `${pp}/.llm-wiki/hub-review-state.json`
  const rawState = await readFile(statePath).catch(() => null)
  const reviewedAtByPath: Record<string, string> = {}
  if (rawState) {
    try {
      const parsed = parseCommentedJson<unknown>(rawState)
      if (isRecord(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") reviewedAtByPath[k] = v
        }
      }
    } catch {
      // Ignore corrupt state.
    }
  }

  const wikiNodes = await listDirectory(`${pp}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
  const wikiFiles = flattenMarkdown(wikiNodes)
  let checked = 0
  let flagged = 0
  let modelError: string | null = null

  for (const full of wikiFiles) {
    const rel = getRelativePath(full, pp)
    if (rel === "wiki/index.md" || rel === "wiki/overview.md" || rel === "wiki/log.md") continue
    const content = await readFile(full).catch(() => "")
    const { frontmatter } = parseFrontmatter(content)
    const type = typeof frontmatter?.type === "string" ? frontmatter.type.toLowerCase() : ""
    if (type !== "project" && type !== "organization" && type !== "person") continue

    const updated = typeof frontmatter?.updated === "string" ? frontmatter.updated : ""
    if (reviewedAtByPath[rel] && updated && reviewedAtByPath[rel] >= updated) continue

    checked += 1
    try {
      const res = await generateWithModelRole({
        projectPath: pp,
        role: "heavy",
        userPrompt: [
          `Review this wiki hub page (${rel}) for stale open actions, conflicting statuses, or misattributions.`,
          'Reply with JSON only: {"ok":true} if consistent, or {"ok":false,"issue":"one concise sentence"}.',
          "",
          content.slice(0, 6_000),
        ].join("\n"),
        dataClass: "internal",
        maxTokens: 250,
      })
      const m = /\{[\s\S]*\}/.exec(res.text)
      if (m) {
        const parsed: unknown = JSON.parse(m[0])
        if (isRecord(parsed) && parsed.ok === false && typeof parsed.issue === "string" && parsed.issue.trim()) {
          flagged += 1
          const title = `Hub review: ${rel}`
          await reviews().apply(pp, [
            {
              kind: "add",
              items: [
                {
                  type: "contradiction",
                  title,
                  description: parsed.issue.trim(),
                  affectedPages: [rel],
                  options: [],
                },
              ],
            },
          ])
        }
      }
      reviewedAtByPath[rel] = updated || new Date().toISOString().slice(0, 10)
    } catch (err) {
      // Pages reviewed so far stay recorded; the rest are retried on the next run.
      modelError = err instanceof Error ? err.message : String(err)
      checked -= 1
      break
    }
    if (checked >= 5) break
  }

  if (checked > 0) {
    await createDirectory(`${pp}/.llm-wiki`)
    await writeFileAtomic(
      statePath,
      stringifyCommentedJson(reviewedAtByPath, {
        defaultHeader: ["Tracks last hub-page review date per wiki page (.llm-wiki/hub-review-state.json)."],
      }),
    )
  }
  if (modelError !== null) {
    throw new Error(`The heavy model could not review hub pages: ${modelError}`)
  }

  return { checked, flagged }
}
