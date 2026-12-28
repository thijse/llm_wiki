import { describe, expect, it } from "vitest"
import { parseFrontmatter } from "@/lib/frontmatter"
import {
  buildNarratorInput,
  buildOverviewTable,
  cleanNarration,
  highestDataClass,
  isOverviewCurrent,
  matchesOverview,
  overviewRuleKey,
  parseOverviewDefinitions,
  shouldWaitAfterFailure,
  type OverviewDefinition,
  type OverviewPage,
} from "./overviews"

function page(path: string, text: string, version = "v1"): OverviewPage {
  const { frontmatter, body } = parseFrontmatter(text)
  return { path, version, frontmatter, body }
}

function definition(extra: Record<string, unknown> = {}): OverviewDefinition {
  const { definitions } = parseOverviewDefinitions({
    overviews: [{ id: "projects", title: "Projects", select: { types: ["project"] }, columns: ["status"], ...extra }],
  })
  return definitions[0]
}

describe("overview definitions", () => {
  it("skips entries without an id or a selection rule, and duplicates, and says why", () => {
    const { definitions, problems } = parseOverviewDefinitions({
      overviews: [
        { id: "Bad Id", select: { types: ["x"] } },
        { id: "all", select: {} },
        { id: "projects", select: { tags: "Voice, #ml" } },
        { id: "projects", select: { types: ["other"] } },
      ],
    })
    expect(definitions.map((d) => d.id)).toEqual(["projects"])
    expect(definitions[0].select.tags).toEqual(["voice", "#ml"])
    expect(problems).toHaveLength(3)
    expect(problems.join("\n")).toMatch(/no selection rule/)
    expect(problems.join("\n")).toMatch(/defined twice/)
  })

  it("never uses app pages, list pages or other overviews", () => {
    const def = definition({ select: { folders: ["wiki"] } })
    const fm = parseFrontmatter("---\ntype: project\n---\n").frontmatter
    expect(matchesOverview(def, { path: "wiki/projects/a.md", frontmatter: fm })).toBe(true)
    for (const p of ["wiki/index.md", "wiki/overview.md", "wiki/lists/x.md", "wiki/overviews/projects.md"]) {
      expect(matchesOverview(def, { path: p, frontmatter: fm })).toBe(false)
    }
  })

  it("needs every given rule to match, but only one value within a rule", () => {
    const def = definition({ select: { types: ["project", "programme"], tags: ["voice"], folders: ["projects"] } })
    const match = (path: string, fm: string) =>
      matchesOverview(def, { path, frontmatter: parseFrontmatter(fm).frontmatter })
    expect(match("wiki/projects/a.md", "---\ntype: programme\ntags: [Voice, ml]\n---\n")).toBe(true)
    expect(match("wiki/projects/a.md", "---\ntype: project\ntags: [ml]\n---\n")).toBe(false)
    expect(match("wiki/other/a.md", "---\ntype: project\ntags: [voice]\n---\n")).toBe(false)
  })
})

describe("overview table", () => {
  it("links every row, escapes pipes, marks missing values and counts rows over the limit", () => {
    const def = definition({ maxRows: 2 })
    const table = buildOverviewTable(def, [
      page("wiki/projects/b.md", "---\ntitle: Beta | B\nstatus: open\n---\n"),
      page("wiki/projects/a.md", "---\ntitle: Alpha\n---\n"),
      page("wiki/projects/c.md", "---\ntitle: Gamma\nstatus: done\n---\n"),
    ])
    const rows = table.split("\n")
    expect(rows[0]).toBe("| Page | Title | status |")
    expect(rows[2]).toBe("| [[projects/a]] | Alpha | – |")
    expect(rows[3]).toBe("| [[projects/b]] | Beta \\| B | open |")
    expect(table).toContain("1 more matching page(s) are not shown (limit 2)")
    expect(table).not.toContain("Gamma")
  })

  it("says so when no page matches", () => {
    expect(buildOverviewTable(definition(), [])).toMatch(/No pages match/)
  })
})

describe("keeping overviews current", () => {
  const def = definition()
  const ruleKey = overviewRuleKey(def)
  const stored = { ruleKey, inputs: { "wiki/a.md": "v1" }, status: "current" as const }

  it("is current only with the same rule, the same pages and the same versions", () => {
    expect(isOverviewCurrent(stored, ruleKey, { "wiki/a.md": "v1" }, true)).toBe(true)
    expect(isOverviewCurrent(stored, ruleKey, { "wiki/a.md": "v2" }, true)).toBe(false)
    expect(isOverviewCurrent(stored, ruleKey, { "wiki/a.md": "v1", "wiki/new.md": "v1" }, true)).toBe(false)
    expect(isOverviewCurrent(stored, ruleKey, {}, true)).toBe(false)
    expect(isOverviewCurrent(stored, overviewRuleKey(definition({ columns: ["owner"] })), { "wiki/a.md": "v1" }, true)).toBe(false)
    expect(isOverviewCurrent(stored, ruleKey, { "wiki/a.md": "v1" }, false)).toBe(false)
    expect(isOverviewCurrent({ ...stored, status: "needs-refresh" }, ruleKey, { "wiki/a.md": "v1" }, true)).toBe(false)
  })

  it("waits an hour after a failure unless the pages change", () => {
    const failed = { ...stored, status: "failed" as const, refreshedAt: "2026-01-01T10:00:00Z" }
    const at = (time: string) => Date.parse(time)
    expect(shouldWaitAfterFailure(failed, ruleKey, { "wiki/a.md": "v1" }, at("2026-01-01T10:30:00Z"))).toBe(true)
    expect(shouldWaitAfterFailure(failed, ruleKey, { "wiki/a.md": "v1" }, at("2026-01-01T11:01:00Z"))).toBe(false)
    expect(shouldWaitAfterFailure(failed, ruleKey, { "wiki/a.md": "v2" }, at("2026-01-01T10:30:00Z"))).toBe(false)
  })
})

describe("summaries", () => {
  it("are sent with the strictest data class of their pages", () => {
    const pub = page("wiki/a.md", "---\ndata_class: public\n---\n")
    const restricted = page("wiki/b.md", "---\ndata_class: restricted\n---\n")
    const plain = page("wiki/c.md", "# C\n")
    expect(highestDataClass([pub])).toBe("public")
    expect(highestDataClass([pub, plain])).toBe("internal")
    expect(highestDataClass([pub, restricted, plain])).toBe("restricted")
  })

  it("give the model a limited view of the pages and say how many are left out", () => {
    const pages = [page("wiki/a.md", "# A\n" + "x".repeat(100)), page("wiki/b.md", "# B\n")]
    const input = buildNarratorInput(definition(), "TABLE", pages, { maxPages: 1, charsPerPage: 10 })
    expect(input).toContain("TABLE")
    expect(input).toContain("- wiki/a.md (a): # A xxxxxx")
    expect(input).not.toContain("wiki/b.md")
    expect(input).toContain("1 more page(s)")
  })

  it("drop code fences, comments and top-level headings from the model's text", () => {
    const cleaned = cleanNarration("```markdown\n# Title\nText <!-- overview-builder:table:end --> more\n```")
    expect(cleaned).toBe("### Title\nText  more")
    expect(cleanNarration("y".repeat(30), 10)).toBe(`${"y".repeat(10)}…`)
  })
})
