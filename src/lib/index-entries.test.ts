import { describe, expect, it } from "vitest"
import {
  applyIndexEntries,
  applyOverviewEntries,
  MAX_TOP_ENTRIES,
  parseIndexEntries,
  splitIndexEntries,
} from "./index-entries"

const entry = (path: string, priority: number, title = path) => ({ path, title, priority })

describe("index entries from plugins", () => {
  it("only accept pages under wiki/, never the app's own pages", () => {
    expect(() => parseIndexEntries([{ path: "../x.md", title: "X" }])).toThrow(/under wiki/)
    expect(() => parseIndexEntries([{ path: "wiki/index.md", title: "X" }])).toThrow(/under wiki/)
    expect(() => parseIndexEntries([{ path: "wiki/a.txt", title: "X" }])).toThrow(/under wiki/)
    const [parsed] = parseIndexEntries([{ path: "wiki\\a.md", title: "A\n]] b", priority: 140 }])
    expect(parsed).toEqual({ path: "wiki/a.md", title: "A ] ] b", priority: 100 })
  })

  it("put important entries on top (with a limit), the rest below, and skip missing pages", () => {
    const many = Array.from({ length: MAX_TOP_ENTRIES + 2 }, (_, i) => entry(`wiki/o/${i}.md`, 90))
    const split = splitIndexEntries(
      { "plugin:a": [...many, entry("wiki/low.md", 10), entry("wiki/gone.md", 99)] },
      (p) => p !== "wiki/gone.md",
    )
    expect(split.top).toHaveLength(MAX_TOP_ENTRIES)
    expect(split.more.map((e) => e.path)).toContain("wiki/low.md")
    expect(split.more).toHaveLength(3)
    expect([...split.top, ...split.more].some((e) => e.path === "wiki/gone.md")).toBe(false)
  })

  it("keep one entry per page when two plugins register it, with the higher priority", () => {
    const split = splitIndexEntries(
      { "plugin:a": [entry("wiki/x.md", 10, "From A")], "plugin:b": [entry("wiki/x.md", 70, "From B")] },
      () => true,
    )
    expect(split.top.map((e) => e.title)).toEqual(["From B"])
    expect(split.more).toHaveLength(0)
  })
})

describe("writing entries into index.md", () => {
  const index = "---\ntype: index\n---\n# Wiki Index\n\n## Concepts\n- [[a]]\n\n## Recently Updated\n- [[b]]\n"

  it("places important entries under the heading and the rest before Recently Updated", () => {
    const next = applyIndexEntries(index, { top: [entry("wiki/overviews/p.md", 80, "Projects")], more: [entry("wiki/lists/x.md", 0, "X")] })
    const top = next.indexOf("[[overviews/p]] — Projects")
    const more = next.indexOf("[[lists/x]] — X")
    expect(top).toBeGreaterThan(next.indexOf("# Wiki Index"))
    expect(top).toBeLessThan(next.indexOf("## Concepts"))
    expect(more).toBeGreaterThan(next.indexOf("## Concepts"))
    expect(more).toBeLessThan(next.indexOf("## Recently Updated"))
    expect(next).toContain("- [[a]]")
    expect(next).toContain("- [[b]]")
  })

  it("updates in place, gives the same text twice, and removes empty sections", () => {
    const once = applyIndexEntries(index, { top: [entry("wiki/p.md", 80, "P")], more: [] })
    expect(applyIndexEntries(once, { top: [entry("wiki/p.md", 80, "P")], more: [] })).toBe(once)
    const renamed = applyIndexEntries(once, { top: [entry("wiki/p.md", 80, "P2")], more: [] })
    expect(renamed.match(/index-entries:top:start/g)).toHaveLength(1)
    expect(renamed).toContain("— P2")
    const removed = applyIndexEntries(once, { top: [], more: [] })
    expect(removed).not.toContain("index-entries")
    expect(removed).toContain("## Concepts")
  })

  it("adds only the important entries to overview.md", () => {
    const next = applyOverviewEntries("# Overview\n\nSummary.\n", [entry("wiki/p.md", 80, "P")])
    expect(next).toBe("# Overview\n\n<!-- index-entries:top:start -->\n## Overviews and lists\n- [[p]] — P\n<!-- index-entries:top:end -->\n\nSummary.\n")
  })
})
