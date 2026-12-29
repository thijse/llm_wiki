/**
 * Repeat-safe keys: an outside program that retries a request (after a timeout, for example) sends
 * the same key again and gets the first result back instead of starting the work twice.
 *
 * Results of finished work are kept for a day in `.llm-wiki/repeat-keys.json`, so a retry after a
 * worker restart is safe too. Failed work is not kept: a retry of a failure runs again.
 */
import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { pathKey } from "@/lib/runs"
import { isRecord } from "@/rpc/params"
import { RpcError, RpcErrorCode } from "@/rpc/peer"

export const REPEAT_KEY_TTL_MS = 24 * 60 * 60 * 1000
const MAX_SAVED_KEYS = 200
const MAX_KEY_LENGTH = 200

export interface SavedRepeatKey {
  key: string
  savedAt: number
  result: unknown
}

export interface RepeatKeyIo {
  load(projectPath: string): Promise<unknown>
  save(projectPath: string, entries: SavedRepeatKey[]): Promise<void>
  now?: () => number
}

/** A usable key, or undefined; refuses keys that are too long or contain control characters. */
export function parseRepeatKey(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string" || value.length > MAX_KEY_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new RpcError(
      RpcErrorCode.InvalidRequest,
      `A repeat-safe key must be text of at most ${MAX_KEY_LENGTH} characters, without line breaks`,
    )
  }
  return value
}

/** True when a saved entry has a key and a save time. */
function isSavedRepeatKey(value: unknown): value is SavedRepeatKey {
  return isRecord(value) && typeof value.key === "string" && typeof value.savedAt === "number"
}

/** The usable entries of the saved file; an empty list when it is not a list. */
function parseSaved(raw: unknown): SavedRepeatKey[] {
  return Array.isArray(raw) ? raw.filter(isSavedRepeatKey) : []
}

/** Marks a result as a repeat, so the client can tell it did not start new work. */
function asRepeat<T>(result: T): T {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    return { ...result, repeated: true }
  }
  return result
}

/** Creates a store of repeat-safe keys that reads and writes its saved keys through `io`, so tests can replace the file. */
export function createRepeatKeyStore(io: RepeatKeyIo) {
  const now = io.now ?? Date.now
  const active = new Map<string, Promise<unknown>>()
  // Read-modify-write of one project's file must not interleave.
  const chains = new Map<string, Promise<unknown>>()

  function serialized<T>(projectPath: string, fn: () => Promise<T>): Promise<T> {
    const key = pathKey(projectPath)
    const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn)
    chains.set(
      key,
      next.catch(() => {
        /* the caller gets this error from `next`; the chain only has to keep going */
        return undefined
      }),
    )
    return next
  }

  async function fresh(projectPath: string): Promise<SavedRepeatKey[]> {
    const cutoff = now() - REPEAT_KEY_TTL_MS
    return parseSaved(await io.load(projectPath)).filter((e) => e.savedAt >= cutoff)
  }

  return {
    /**
     * Runs `start` once per key and project. A second call with the same key while the work runs
     * joins it; a call after it finished (within a day) gets the saved result.
     * `scope` keeps keys of different kinds of work apart (for example "plugins.run:tagger").
     * `keep` decides whether a result is final; one that is not (a stopped run) lets a retry run again.
     */
    async runOnce<T>(
      projectPath: string,
      scope: string,
      key: string | undefined,
      start: () => Promise<T>,
      keep: (result: T) => boolean = () => true,
    ): Promise<T> {
      if (!key) return start()
      const fullKey = `${scope}:${key}`
      const activeKey = `${pathKey(projectPath)}|${fullKey}`
      const running = active.get(activeKey)
      if (running) return asRepeat((await running) as T)

      const saved = (await serialized(projectPath, () => fresh(projectPath))).find((e) => e.key === fullKey)
      if (saved) return asRepeat(saved.result as T)

      const work = start()
      active.set(activeKey, work)
      try {
        const result = await work
        if (!keep(result)) return result
        await serialized(projectPath, async () => {
          const kept = (await fresh(projectPath)).filter((e) => e.key !== fullKey)
          kept.push({ key: fullKey, savedAt: now(), result })
          await io.save(projectPath, kept.slice(-MAX_SAVED_KEYS))
        }).catch((err: unknown) => console.warn(`[repeat-keys] Could not save the key of ${projectPath}:`, err))
        return result
      } finally {
        active.delete(activeKey)
      }
    },
  }
}

export type RepeatKeyStore = ReturnType<typeof createRepeatKeyStore>

/** Where a project's saved repeat-safe keys are stored. */
function keysPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/repeat-keys.json`
}

/** The store the worker uses: one JSON file per project. */
export const repeatKeys: RepeatKeyStore = createRepeatKeyStore({
  async load(projectPath) {
    const path = keysPath(projectPath)
    if (!(await fileExists(path))) return []
    try {
      return JSON.parse(await readFile(path)) as unknown
    } catch (err) {
      console.warn(`[repeat-keys] Ignoring an unreadable ${path}:`, err)
      return []
    }
  },
  async save(projectPath, entries) {
    await createDirectory(`${normalizePath(projectPath)}/.llm-wiki`)
    await writeFileAtomic(keysPath(projectPath), JSON.stringify(entries))
  },
})
