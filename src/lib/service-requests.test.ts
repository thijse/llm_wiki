import { describe, expect, it } from "vitest"
import {
  assertSafeProjectRelPath,
  parseDefaultChangeMode,
  parseReadinessPaths,
  parseSourceBatchOptions,
  parseSourceRecords,
  parseSubmittedChanges,
} from "./service-requests"

describe("project paths from plugins and outside programs", () => {
  it("accept project content only, cleaned up", () => {
    expect(assertSafeProjectRelPath("\\wiki\\a.md")).toBe("wiki/a.md")
    expect(assertSafeProjectRelPath("/raw/sources/x.txt")).toBe("raw/sources/x.txt")
    expect(assertSafeProjectRelPath("purpose.md")).toBe("purpose.md")
    expect(assertSafeProjectRelPath("schema.md")).toBe("schema.md")
  })

  it("refuse escapes, drive letters, the app's own folder and anything outside content", () => {
    for (const bad of ["", "  ", "wiki/../x.md", "C:/wiki/a.md", "wiki//a.md", "wiki/.llm-wiki/x", ".llm-wiki/project.json", "notes/a.md", "README.md"]) {
      expect(() => assertSafeProjectRelPath(bad), bad).toThrow()
    }
    expect(() => parseReadinessPaths(["wiki/a.md", "../etc"])).toThrow()
    expect(parseReadinessPaths(["wiki\\a.md", 3])).toEqual(["wiki/a.md"])
  })
})

describe("change requests", () => {
  it("keep deletes, evidence strings and the base version, and need a reason", () => {
    const [change] = parseSubmittedChanges([
      { path: "wiki/a.md", action: "delete", reason: " Duplicate ", evidence: ["wiki/b.md", 5], baseVersion: "v1", mode: "bogus" },
    ])
    expect(change).toEqual({
      path: "wiki/a.md",
      action: "delete",
      mode: undefined,
      section: undefined,
      content: undefined,
      baseVersion: "v1",
      reason: "Duplicate",
      evidence: ["wiki/b.md"],
    })
    expect(() => parseSubmittedChanges([{ path: "wiki/a.md", reason: "  " }])).toThrow(/reason/)
    expect(() => parseSubmittedChanges({})).toThrow(/array/)
  })

  it("turn everything into proposals for propose-only authors, except discussions", () => {
    const parsed = parseSubmittedChanges(
      [
        { path: "wiki/a.md", reason: "r", mode: "apply" },
        { path: "wiki/b.md", reason: "r", mode: "discussion" },
      ],
      true,
    )
    expect(parsed.map((c) => c.mode)).toEqual(["propose", "discussion"])
    expect(parseDefaultChangeMode("apply", true)).toBe("propose")
    expect(parseDefaultChangeMode("discussion")).toBe("discussion")
    expect(parseDefaultChangeMode("bogus")).toBe("apply")
  })
})

describe("source requests", () => {
  it("need an id, a title and content, and drop unknown data classes", () => {
    const [record] = parseSourceRecords([
      { id: "1", title: "T", content: "C", dataClass: "secret", tags: ["a", 1], date: "2026-01-01" },
    ])
    expect(record.dataClass).toBeUndefined()
    expect(record.tags).toEqual(["a"])
    expect(parseSourceRecords([{ id: "2", title: "T", content: "C", dataClass: "restricted" }])[0].dataClass).toBe("restricted")
    expect(() => parseSourceRecords([{ id: "3", title: "T" }])).toThrow(/record\[0\]/)
    expect(() => parseSourceRecords(null)).toThrow(/records/)
  })

  it("default to a cursor listing without deletions", () => {
    expect(parseSourceBatchOptions({})).toEqual({
      checkpoint: undefined,
      listingMode: "cursor",
      completeListing: false,
      deletedIds: undefined,
      presentIds: undefined,
      confirmLargeDelete: false,
    })
    expect(parseSourceBatchOptions({ listingMode: "full", completeListing: true, deletedIds: ["x"], presentIds: ["y"], confirmLargeDelete: true }))
      .toMatchObject({ listingMode: "full", completeListing: true, deletedIds: ["x"], presentIds: ["y"], confirmLargeDelete: true })
  })
})
