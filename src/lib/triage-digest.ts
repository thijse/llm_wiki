/**
 * Weekly digests for low-value items. Triage rates some items "low": worth a line, not a page.
 * Each connector gets one digest source per ISO week under `raw/sources/digests/<pluginId>/`,
 * rebuilt from `.llm-wiki/triage-digests/<pluginId>.json` so a week's lines survive later runs.
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import type { DataClass } from "@/lib/platform-services"
import { submitSourceBatch, type SourceBatchResult } from "@/lib/source-submission"
import { isRecord } from "@/rpc/params"

export interface TriageDigestEntry {
  id: string
  title: string
  date?: string
  summary: string
  dataClass?: DataClass
}

type DigestStore = Record<string, Record<string, TriageDigestEntry>>

/** The plugin id with characters that are unsafe in a file name replaced by `_`. */
function safePluginId(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")
}

/** Where a plugin's saved digest lines are kept. */
function storePath(projectPath: string, pluginId: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/triage-digests/${safePluginId(pluginId)}.json`
}

/** The ISO week of a date as `YYYY-wNN`; uses today when the date is missing or not valid. */
export function isoWeekOf(date: string | undefined, now = new Date()): string {
  const parsed = date && /^\d{4}-\d{2}-\d{2}/.test(date) ? new Date(`${date.slice(0, 10)}T12:00:00Z`) : now
  const d = Number.isNaN(parsed.getTime()) ? now : parsed
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const dayNum = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${tmp.getUTCFullYear()}-w${String(weekNo).padStart(2, "0")}`
}

/**
 * One line of text for a digest: the model's summary, or else the connector's own line (for example
 * "Kim Lee: release moved to May"), or else the start of the item.
 */
export function digestSummary(knowledge: string | undefined, content: string, connectorLine?: string): string {
  if (knowledge?.trim()) return knowledge.trim()
  if (connectorLine?.trim()) return connectorLine.trim()
  const body = content
    .replace(/^---[\s\S]*?\n---\s*\n/, "")
    .replace(/^#.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim()
  return body.length > 200 ? `${body.slice(0, 200).trimEnd()}...` : body
}

/** Reads a plugin's saved digest lines by week; empty when the file is missing or broken. */
async function loadStore(projectPath: string, pluginId: string): Promise<DigestStore> {
  try {
    const parsed: unknown = JSON.parse(await readFile(storePath(projectPath, pluginId)))
    return isRecord(parsed) ? (parsed as DigestStore) : {}
  } catch {
    return {}
  }
}

const CLASS_RANK: Record<DataClass, number> = { public: 0, internal: 1, restricted: 2 }

/**
 * Writes one week's digest as a list sorted by date. The digest takes the strictest data class of its
 * items, so it is never shared more freely than any of them.
 */
export function renderDigest(pluginId: string, week: string, entries: readonly TriageDigestEntry[]): {
  title: string
  content: string
  dataClass: DataClass
  date: string
} {
  const sorted = [...entries].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.title.localeCompare(b.title))
  const dataClass = sorted.reduce<DataClass>(
    (acc, e) => (e.dataClass && CLASS_RANK[e.dataClass] > CLASS_RANK[acc] ? e.dataClass : acc),
    "public",
  )
  const title = `${pluginId} digest ${week.toUpperCase()}`
  // Source submission adds the title as the page heading, so the body starts with the intro line.
  const lines = [
    "Short items that were judged worth a line but not a page of their own.",
    "",
    ...sorted.map((e) => `- **${e.date ?? "undated"}** ${e.title}: ${e.summary}`),
  ]
  return { title, content: `${lines.join("\n")}\n`, dataClass, date: sorted[0]?.date ?? "" }
}

/** Adds entries to their weeks' digests and rewrites those digest sources. */
export async function appendToTriageDigest(
  projectPath: string,
  pluginId: string,
  entries: readonly TriageDigestEntry[],
): Promise<SourceBatchResult | null> {
  if (entries.length === 0) return null
  const store = await loadStore(projectPath, pluginId)
  const touched = new Set<string>()
  for (const entry of entries) {
    const week = isoWeekOf(entry.date)
    store[week] = { ...(store[week] ?? {}), [entry.id]: entry }
    touched.add(week)
  }
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki/triage-digests`)
  await writeFileAtomic(storePath(pp, pluginId), `${JSON.stringify(store, null, 2)}\n`)

  const safeId = safePluginId(pluginId)
  const records = Array.from(touched).sort().map((week) => {
    const rendered = renderDigest(pluginId, week, Object.values(store[week]))
    return {
      id: `triage-digest:${week}`,
      title: rendered.title,
      content: rendered.content,
      date: rendered.date || undefined,
      dataClass: rendered.dataClass,
      relativePath: `raw/sources/digests/${safeId}/${safeId}-digest-${week}.md`,
      tags: ["digest"],
    }
  })
  return submitSourceBatch({ projectPath: pp, importerId: pluginId, records })
}
