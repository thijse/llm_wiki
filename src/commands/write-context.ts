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

function store(): WriteContextStore {
  globalThis.__llmWikiWriteContext ??= simpleStore()
  return globalThis.__llmWikiWriteContext
}

export function setWriteContextStore(next: WriteContextStore): void {
  globalThis.__llmWikiWriteContext = next
}

export function withWriteAuthor<T>(who: WriteAuthor, fn: () => T): T {
  return store().run(who, fn)
}

export function currentWriteAuthor(): WriteAuthor | undefined {
  return store().get()
}
