import { describe, expect, it } from "vitest"
import { buildKnowledgeRows, rowsToRender, visibleRowRange } from "./knowledge-tree-window"

const page = (path: string) => ({ path })

describe("buildKnowledgeRows", () => {
  const groups = [
    ["entity", [page("wiki/entities/a.md"), page("wiki/entities/b.md")]],
    ["concept", [page("wiki/concepts/c.md")]],
  ] as const

  it("lists pages only under expanded groups, in group order", () => {
    const rows = buildKnowledgeRows(groups, new Set(["concept"]), [], false)

    expect(rows.map((row) => row.key)).toEqual(["type:entity", "type:concept", "page:wiki/concepts/c.md"])
    expect(rows[0]).toEqual({ kind: "group", key: "type:entity", type: "entity", count: 2, expanded: false })
    expect(rows[1]).toMatchObject({ expanded: true, count: 1 })
  })

  it("adds the raw sources group last and its files only when expanded", () => {
    const sources = [page("raw/sources/x.pdf"), page("raw/sources/y.md")]

    const collapsed = buildKnowledgeRows(groups, new Set(), sources, false)
    expect(collapsed.slice(-1)).toEqual([{ kind: "group", key: "raw-sources", type: null, count: 2, expanded: false }])

    const expanded = buildKnowledgeRows(groups, new Set(), sources, true)
    expect(expanded.slice(-3).map((row) => row.key)).toEqual([
      "raw-sources",
      "source:raw/sources/x.pdf",
      "source:raw/sources/y.md",
    ])
  })

  it("omits the raw sources group when there are none, even if it was expanded", () => {
    expect(buildKnowledgeRows([], new Set(), [], true)).toEqual([])
  })

  it("produces unique keys when a page and a raw source share a path", () => {
    const rows = buildKnowledgeRows([["source", [page("x.md")]]], new Set(["source"]), [page("x.md")], true)
    const keys = rows.map((row) => row.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe("visibleRowRange", () => {
  const base = { scrollTop: 0, listTop: 40, viewportHeight: 280, rowHeight: 28, rowCount: 1000, overscan: 10 }

  it("covers the viewport plus overscan below at the top of the list", () => {
    // The header (40px) is visible, so rows 0..8.6 are on screen.
    expect(visibleRowRange(base)).toEqual({ start: 0, end: 19 })
  })

  it("adds overscan on both sides in the middle of the list", () => {
    expect(visibleRowRange({ ...base, scrollTop: 40 + 28 * 500 })).toEqual({ start: 490, end: 520 })
  })

  it("clamps to the row count at the end of the list", () => {
    expect(visibleRowRange({ ...base, scrollTop: 40 + 28 * 995 })).toEqual({ start: 985, end: 1000 })
  })

  it("is empty for an empty list and never inverted when scrolled past the end", () => {
    expect(visibleRowRange({ ...base, rowCount: 0 })).toEqual({ start: 0, end: 0 })
    expect(visibleRowRange({ ...base, rowCount: 5, scrollTop: 10_000 })).toEqual({ start: 5, end: 5 })
  })

  it("follows a scaled row height (interface zoom)", () => {
    expect(visibleRowRange({ ...base, rowHeight: 56, scrollTop: 40 + 56 * 100 })).toEqual({ start: 90, end: 115 })
  })

  it("treats a zero row height as 1px instead of dividing by zero", () => {
    expect(visibleRowRange({ ...base, rowHeight: 0, rowCount: 3 })).toEqual({ start: 0, end: 3 })
  })
})

describe("rowsToRender", () => {
  const rows = ["a", "b", "c", "d", "e", "f"]

  it("returns the rows in range with their absolute index", () => {
    expect(rowsToRender(rows, { start: 2, end: 4 }, -1)).toEqual([
      { row: "c", index: 2 },
      { row: "d", index: 3 },
    ])
  })

  it("keeps a focused row above the range first", () => {
    expect(rowsToRender(rows, { start: 3, end: 5 }, 0).map((r) => r.index)).toEqual([0, 3, 4])
  })

  it("keeps a focused row below the range last", () => {
    expect(rowsToRender(rows, { start: 0, end: 2 }, 5).map((r) => r.index)).toEqual([0, 1, 5])
  })

  it("does not duplicate a focused row inside the range or invent a missing one", () => {
    expect(rowsToRender(rows, { start: 0, end: 3 }, 1)).toHaveLength(3)
    expect(rowsToRender(rows, { start: 0, end: 3 }, 9)).toHaveLength(3)
  })
})
