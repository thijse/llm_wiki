import { AsyncLocalStorage } from "node:async_hooks"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { refreshIndexEntries, registerIndexEntries } from "./index-entries-service"

const failNextIndexWrite = vi.hoisted(() => ({ message: "" }))

vi.mock("@/commands/fs", () => ({
  fileExists: async (p: string) => fs.access(p).then(() => true, () => false),
  readFile: async (p: string) => fs.readFile(p, "utf8"),
  writeFile: async (p: string, content: string) => {
    if (failNextIndexWrite.message && p.endsWith("index.md")) {
      const message = failNextIndexWrite.message
      failNextIndexWrite.message = ""
      throw new Error(message)
    }
    await fs.writeFile(p, content, "utf8")
  },
  writeFileAtomic: async (p: string, content: string) => {
    await fs.mkdir(path.dirname(p), { recursive: true })
    // A delay lets two registrations overlap if they are not queued.
    await new Promise((r) => setTimeout(r, 5))
    await fs.writeFile(p, content, "utf8")
  },
  parseHeldWrite: (err: unknown) => {
    const m = /Held \((re-revert|loop)\): (.+)$/s.exec(err instanceof Error ? err.message : String(err))
    return m ? { kind: m[1], reason: m[2] } : null
  },
}))

describe("index entries service", () => {
  let dir = ""
  const read = (rel: string) => fs.readFile(path.join(dir, rel), "utf8")

  beforeEach(async () => {
    dir = (await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-ie-"))).replace(/\\/g, "/")
    await fs.mkdir(path.join(dir, "wiki/overviews"), { recursive: true })
    await fs.writeFile(path.join(dir, "wiki/index.md"), "# Index\n\n## Recently Updated\n- [[x]]\n")
    await fs.writeFile(path.join(dir, "wiki/overviews/a.md"), "# A\n")
    await fs.writeFile(path.join(dir, "wiki/overviews/b.md"), "# B\n")
    const als = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({ run: (who, fn) => als.run(who, fn), get: () => als.getStore() })
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("keeps the entries of two plugins that register at the same time", async () => {
    await Promise.all([
      registerIndexEntries({ projectPath: dir, owner: "plugin:a", entries: [{ path: "wiki/overviews/a.md", title: "A", priority: 80 }] }),
      registerIndexEntries({ projectPath: dir, owner: "plugin:b", entries: [{ path: "wiki/overviews/b.md", title: "B", priority: 80 }] }),
    ])
    const index = await read("wiki/index.md")
    expect(index).toContain("[[overviews/a]] — A")
    expect(index).toContain("[[overviews/b]] — B")
  })

  it("does not fail when the index is held back, and writes the entries on the next refresh", async () => {
    failNextIndexWrite.message = "Held (loop): The page flipped between two versions 4 times this week"
    const written = await registerIndexEntries({
      projectPath: dir,
      owner: "plugin:a",
      entries: [{ path: "wiki/overviews/a.md", title: "A", priority: 80 }],
    })
    expect(written).toBe(0)
    expect(await read("wiki/index.md")).not.toContain("overviews/a")
    await refreshIndexEntries(dir)
    expect(await read("wiki/index.md")).toContain("[[overviews/a]] — A")
  })

  it("tries once more when the index changed between reading and writing", async () => {
    failNextIndexWrite.message = "Conflict: 'wiki/index.md' changed since it was read"
    const written = await registerIndexEntries({
      projectPath: dir,
      owner: "plugin:a",
      entries: [{ path: "wiki/overviews/a.md", title: "A", priority: 80 }],
    })
    expect(written).toBe(1)
    expect(await read("wiki/index.md")).toContain("[[overviews/a]]")
  })

  it("leaves out the entries of plugins that are no longer installed", async () => {
    await registerIndexEntries({ projectPath: dir, owner: "plugin:a", entries: [{ path: "wiki/overviews/a.md", title: "A", priority: 80 }] })
    await registerIndexEntries({ projectPath: dir, owner: "plugin:b", entries: [{ path: "wiki/overviews/b.md", title: "B", priority: 80 }] })
    await refreshIndexEntries(dir, { isOwnerActive: (owner) => owner === "plugin:b" })
    const index = await read("wiki/index.md")
    expect(index).not.toContain("overviews/a")
    expect(index).toContain("[[overviews/b]]")
  })
})
