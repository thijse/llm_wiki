/**
 * Who makes a change to project content, and why (see the write gate in the Rust core). A workflow
 * states it once with `withWriteAuthor`; every write and delete inside it carries it along.
 * In the background worker each run keeps its own author, also when several run at once.
 */

export interface WriteAuthor {
  /** `user`, `ingest`, or `<kind>:<name>`, for example `maintenance:dedup-merge`. */
  author: string
  /** Required for every author except `user`. */
  reason?: string
  /** Paths of the sources the change is based on. */
  evidence?: string[]
  run?: string
  /** The Activity the change belongs to, for example "ingest" or "plugin:tag-index"; derived from the author when absent. */
  activity?: string
  /** Optional content hash the writer read; a different file now causes a conflict. */
  baseVersion?: string
}

export interface WriteContextStore {
  run<T>(who: WriteAuthor, fn: () => T): T
  get(): WriteAuthor | undefined
}

/**
 * For the app window, which has no AsyncLocalStorage: the author only covers the synchronous start
 * of `fn`, so writes after an `await` count as the user's. Background work runs in the worker.
 */
function simpleStore(): WriteContextStore {
  let current: WriteAuthor | undefined
  return {
    run<T>(who: WriteAuthor, fn: () => T): T {
      const previous = current
      current = who
      try {
        return fn()
      } finally {
        current = previous
      }
    },
    get: () => current,
  }
}

// One store per process: kept on globalThis so a fresh copy of this module (vi.resetModules) sees it too.
declare global {
  var __llmWikiWriteContext: WriteContextStore | undefined
}

/** Returns the process's author store, creating the simple window store the first time when none was set. */
function store(): WriteContextStore {
  globalThis.__llmWikiWriteContext ??= simpleStore()
  return globalThis.__llmWikiWriteContext
}

/** Replaces the author store; the worker installs one that follows each run across `await`. */
export function setWriteContextStore(next: WriteContextStore): void {
  globalThis.__llmWikiWriteContext = next
}

/** Runs `fn` with this author, so every write and delete inside it is recorded under that author. */
export function withWriteAuthor<T>(who: WriteAuthor, fn: () => T): T {
  return store().run(who, fn)
}

/** Returns the author of the work running now, or undefined, which the write gate treats as the user. */
export function currentWriteAuthor(): WriteAuthor | undefined {
  return store().get()
}

/** The write gate's version of a text: the first 16 bytes of its SHA-256, as hex (`version_of` in Rust). */
export async function textVersion(content: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)))
  return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Runs `write` so that it only succeeds if the file still holds `read`, the text the change is
 * based on; otherwise the gate refuses it ("changed since it was read"). With `read` null (the
 * file did not exist) `write` runs as before. Keeps the current author.
 */
export async function basedOn<T>(read: string | null, write: () => Promise<T>): Promise<T> {
  if (read === null) return write()
  const who: WriteAuthor = { author: "user", ...currentWriteAuthor(), baseVersion: await textVersion(read) }
  return withWriteAuthor(who, write)
}
