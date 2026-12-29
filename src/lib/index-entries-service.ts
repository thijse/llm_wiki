/**
 * Stores the entries plugins register for `index.md` and `overview.md`, and writes them there.
 * The store is `.llm-wiki/index-entries.json`, so entries survive restarts and the next ingest.
 */
import { fileExists, parseHeldWrite, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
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

// Read-modify-write of the store must not interleave: two plugins finishing at once would lose entries.
const queues = new Map<string, Promise<unknown>>()

/** Runs the job after all earlier jobs for the same project have finished, so store updates happen one at a time. */
function serialized<T>(projectPath: string, fn: () => Promise<T>): Promise<T> {
  const key = projectPath.toLowerCase()
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn)
  queues.set(
    key,
    next.catch(() => {
      /* the caller gets this error from `next`; the queue only has to keep going */
      return undefined
    }),
  )
  return next
}

/** Path of the project's `.llm-wiki/index-entries.json` file. */
function storePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/index-entries.json`
}

/** Reads the stored entries per plugin; returns an empty store when the file is missing or damaged. */
export async function readIndexEntryStore(projectPath: string): Promise<IndexEntryStore> {
  const raw = await readFile(storePath(projectPath)).catch(() => {
    /* no store file yet: no plugin has registered entries */
    return null
  })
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
  return serialized(pp, async () => {
    const store = await readIndexEntryStore(pp)
    if (options.entries.length > 0) store[options.owner] = options.entries
    else delete store[options.owner]
    await writeFileAtomic(storePath(pp), `${JSON.stringify(store, null, 2)}\n`)
    return writeEntries(pp, store, options.run)
  })
}

/**
 * Writes the stored entries into `index.md` and `overview.md`, if those pages exist. With
 * `isOwnerActive`, entries of owners that are gone (an uninstalled plugin) are left out.
 */
export function refreshIndexEntries(
  projectPath: string,
  options: { run?: string; isOwnerActive?: (owner: string) => boolean } = {},
): Promise<number> {
  const pp = normalizePath(projectPath)
  return serialized(pp, async () => {
    const store = await readIndexEntryStore(pp)
    const active = options.isOwnerActive
      ? Object.fromEntries(Object.entries(store).filter(([owner]) => options.isOwnerActive?.(owner)))
      : store
    return writeEntries(pp, active, options.run)
  })
}

/** Writes the entries whose pages exist into `index.md` and `overview.md`, and returns how many of the two pages changed. */
async function writeEntries(pp: string, current: IndexEntryStore, run?: string): Promise<number> {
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
    // A second try covers ingest writing the page between our read and our write.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const text = await readFile(full).catch(() => {
        /* the page does not exist yet; ingest creates it later */
        return null
      })
      if (text === null) break
      const next = apply(text)
      if (next === text) break
      try {
        await withWriteAuthor(
          { author: AUTHOR, reason: "Updated the overviews and lists registered by plugins", run, activity: "index-entries" },
          () => basedOn(text, () => writeFile(full, next)),
        )
        written += 1
        break
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const conflict = message.includes("changed since it was read")
        if (conflict && attempt === 0) continue
        // The entries stay stored; the next refresh (after ingest or a plugin run) writes them.
        if (conflict || parseHeldWrite(err) || message.includes("protected from automated edits")) {
          console.warn(`[index-entries] ${file} was not updated: ${message}`)
          break
        }
        throw err
      }
    }
  }
  return written
}
