import { AsyncLocalStorage } from "node:async_hooks"
import { afterEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("./host", () => ({ invoke }))

import { getRecentChanges, moveChangeRecords } from "./change-records"
import { deleteFile, writeFile } from "./fs"
import {
  basedOn,
  currentWriteAuthor,
  setWriteContextStore,
  textVersion,
  withWriteAuthor,
  type WriteAuthor,
  type WriteContextStore,
} from "./write-context"

const initial = globalThis.__llmWikiWriteContext

afterEach(() => {
  globalThis.__llmWikiWriteContext = initial
  invoke.mockClear()
})

describe("write context", () => {
  it("sends the current author with writes and deletes, and nothing outside a context", async () => {
    await writeFile("C:/Wiki/P/wiki/a.md", "x")
    expect(invoke).toHaveBeenLastCalledWith("write_file", { path: "C:/Wiki/P/wiki/a.md", contents: "x", who: undefined })

    const who = { author: "maintenance:lint", reason: "Remove an empty stub" }
    await withWriteAuthor(who, () => deleteFile("C:/Wiki/P/wiki/a.md"))
    expect(invoke).toHaveBeenLastCalledWith("delete_file", { path: "C:/Wiki/P/wiki/a.md", who })
    expect(currentWriteAuthor()).toBeUndefined()
  })

  it("sends the gate's version of the text a writer read, keeping the author", async () => {
    const who = { author: "librarian:list-builder", reason: "Refresh lists" }
    await withWriteAuthor(who, () => basedOn("# A\n", () => writeFile("C:/Wiki/P/wiki/a.md", "# B\n")))
    // First 16 bytes of SHA-256("# A\n"), the same as `version_of` in the Rust write gate.
    expect(await textVersion("# A\n")).toBe("aa1237b773c38dbddef583c4868aaea7")
    expect(invoke).toHaveBeenLastCalledWith("write_file", {
      path: "C:/Wiki/P/wiki/a.md",
      contents: "# B\n",
      who: { ...who, baseVersion: "aa1237b773c38dbddef583c4868aaea7" },
    })
    await basedOn(null, () => writeFile("C:/Wiki/P/wiki/new.md", "x"))
    expect(invoke).toHaveBeenLastCalledWith("write_file", { path: "C:/Wiki/P/wiki/new.md", contents: "x", who: undefined })
  })

  it("in the window, covers only the synchronous start and restores the previous author", () => {
    globalThis.__llmWikiWriteContext = undefined
    const outer = { author: "ingest", reason: "outer" }
    const inner = { author: "maintenance:x", reason: "inner" }
    withWriteAuthor(outer, () => {
      withWriteAuthor(inner, () => expect(currentWriteAuthor()).toBe(inner))
      expect(currentWriteAuthor()).toBe(outer)
    })
    expect(() => withWriteAuthor(outer, () => { throw new Error("boom") })).toThrow("boom")
    expect(currentWriteAuthor()).toBeUndefined()
  })

  it("in the worker, keeps each run's author across awaits, also when runs overlap", async () => {
    const storage = new AsyncLocalStorage<WriteAuthor>()
    const store: WriteContextStore = { run: (who, fn) => storage.run(who, fn), get: () => storage.getStore() }
    setWriteContextStore(store)
    const seen: string[] = []
    const work = (author: string, delay: number) =>
      withWriteAuthor({ author, reason: "r" }, async () => {
        await new Promise((resolve) => setTimeout(resolve, delay))
        seen.push(`${author}=${currentWriteAuthor()?.author}`)
      })
    await Promise.all([work("ingest", 20), work("maintenance:dedup-merge", 5)])
    expect(seen.sort()).toEqual(["ingest=ingest", "maintenance:dedup-merge=maintenance:dedup-merge"])
  })
})

describe("change record commands", () => {
  it("ask the core for a reader's view of recent changes", async () => {
    await getRecentChanges("C:/Wiki/P", "C:/Wiki/P/wiki/a.md", "ingest")
    expect(invoke).toHaveBeenLastCalledWith("get_recent_changes", { projectPath: "C:/Wiki/P", filePath: "C:/Wiki/P/wiki/a.md", reader: "ingest" })
  })

  it("move records as the current author, sending only the author and the reason", async () => {
    await moveChangeRecords("C:/Wiki/P", "wiki/a.md", "wiki/b.md", "merge")
    expect(invoke).toHaveBeenLastCalledWith("move_change_records", {
      projectPath: "C:/Wiki/P", fromPath: "wiki/a.md", toPath: "wiki/b.md", action: "merge", who: undefined,
    })
    const who = { author: "maintenance:dedup-merge", reason: "Merged duplicates", baseVersion: "v1", run: "run-1" }
    await withWriteAuthor(who, () => moveChangeRecords("C:/Wiki/P", "wiki/a.md", "wiki/b.md", "merge"))
    expect(invoke).toHaveBeenLastCalledWith("move_change_records", {
      projectPath: "C:/Wiki/P", fromPath: "wiki/a.md", toPath: "wiki/b.md", action: "merge",
      who: { author: "maintenance:dedup-merge", reason: "Merged duplicates" },
    })
  })
})
