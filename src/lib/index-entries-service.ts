/**
 * Stores the entries plugins register for `index.md` and `overview.md`, and writes them there.
 * The store is `.llm-wiki/index-entries.json`, so entries survive restarts and the next ingest.
 */
import { fileExists, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { basedOn, withWriteAuthor } from "@/commands/write-context"
import {
  applyIndexEntries,
  applyOverviewEntries,
  splitIndexEntries,
  type IndexEntry,
  type IndexEntryStore,
} from "@/lib/index-entries"
import { normalizePath } from "@/lib/path-utils"

const AUTHOR = "maintenance:index-entries"

function storePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/index-entries.json`
}

export async function readIndexEntryStore(projectPath: string): Promise<IndexEntryStore> {
  const raw = await readFile(storePath(projectPath)).catch(() => null)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const out: IndexEntryStore = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) out[k] = v as IndexEntry[]
    }
    return out
  } catch {
    // A damaged store is rebuilt by the next registration; the index keeps its current text.
    return {}
  }
}

/**
 * Replaces all entries of one plugin and rewrites the two sections. Entries whose page does not
 * exist (yet) are kept in the store but not shown. Returns the number of pages written.
 */
export async function registerIndexEntries(options: {
  projectPath: string
  owner: string
  entries: IndexEntry[]
  run?: string
}): Promise<number> {
  const pp = normalizePath(options.projectPath)
  const store = await readIndexEntryStore(pp)
  if (options.entries.length > 0) store[options.owner] = options.entries
  else delete store[options.owner]
  await writeFileAtomic(storePath(pp), `${JSON.stringify(store, null, 2)}\n`)
  return refreshIndexEntries(pp, store, options.run)
}

/** Writes the stored entries into `index.md` and `overview.md`, if those pages exist. */
export async function refreshIndexEntries(projectPath: string, store?: IndexEntryStore, run?: string): Promise<number> {
  const pp = normalizePath(projectPath)
  const current = store ?? (await readIndexEntryStore(pp))
  const paths = [...new Set(Object.values(current).flat().map((e) => e.path))]
  const existing = new Set<string>()
  for (const p of paths) {
    if (await fileExists(`${pp}/${p}`).catch(() => false)) existing.add(p)
  }
  const split = splitIndexEntries(current, (p) => existing.has(p))
  let written = 0
  for (const [file, apply] of [
    ["wiki/index.md", (text: string) => applyIndexEntries(text, split)],
    ["wiki/overview.md", (text: string) => applyOverviewEntries(text, split.top)],
  ] as const) {
    const full = `${pp}/${file}`
    const text = await readFile(full).catch(() => null)
    if (text === null) continue
    const next = apply(text)
    if (next === text) continue
    await withWriteAuthor(
      { author: AUTHOR, reason: "Updated the overviews and lists registered by plugins", run, activity: "index-entries" },
      () => basedOn(text, () => writeFile(full, next)),
    )
    written += 1
  }
  return written
}
