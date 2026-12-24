import { describe, expect, it } from "vitest"
import { LIMITS, diffBaselines, escapeHtml, renderReport, trimRunLog } from "./html-report.mjs"
import type { HistoryItem, RunRecord } from "./html-report.mjs"

const entry = (rule: string, path: string, count = 1, reason?: string) => ({ tool: "clippy", rule, path, message: "m", count, ...(reason ? { reason } : {}) })
const base = (findings: ReturnType<typeof entry>[]) => ({ version: 1 as const, findings })

describe("diffBaselines", () => {
  it("reports removed entries, added entries and count changes as deltas", () => {
    const before = base([entry("a", "x.rs", 3), entry("b", "y.rs"), entry("c", "z.rs")])
    const after = base([entry("a", "x.rs", 1), entry("c", "z.rs", 2), entry("d", "w.rs", 1, "accepted on purpose")])
    const diff = diffBaselines(before, after)
    expect(diff.removed.map((c) => [c.entry.rule, c.delta])).toEqual([
      ["a", 2],
      ["b", 1],
    ])
    expect(diff.added.map((c) => [c.entry.rule, c.delta])).toEqual([
      ["c", 1],
      ["d", 1],
    ])
  })

  it("treats a missing baseline as empty", () => {
    expect(diffBaselines(null, base([entry("a", "x.rs", 2)])).added[0].delta).toBe(2)
    expect(diffBaselines(base([entry("a", "x.rs")]), null).removed).toHaveLength(1)
  })
})

describe("trimRunLog", () => {
  it("keeps the newest lines and drops blanks", () => {
    expect(trimRunLog(["1", "", "2", "3", "4"], 2)).toEqual(["3", "4"])
  })
})

describe("escapeHtml", () => {
  it("escapes markup in tool messages and paths", () => {
    expect(escapeHtml(`<img src=x onerror="a('b')">&`)).toBe("&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;")
  })
})

describe("renderReport", () => {
  const run = (i: number): RunRecord => ({
    kind: "lint",
    at: `2026-12-24T10:${String(i % 60).padStart(2, "0")}:00.000Z`,
    commit: "abcdef1234",
    tools: ["clippy"],
    changed: null,
    mode: "check",
    status: i === 0 ? "fail" : "pass",
    counts: { block: i === 0 ? 1 : 0, review: 0, report: 0, accepted: 3 },
    block: i === 0 ? [{ tool: "clippy", rule: "r", path: "src/<b>.rs", message: "<script>x</script>", severity: "warning", line: 4 }] : [],
    review: [],
    failures: [],
    durationsMs: {},
  })

  it("stays bounded: caps runs, history and files per rule", () => {
    const many = base(Array.from({ length: 300 }, (_, i) => entry("too_many_lines", `src/f${i}.rs`)))
    const history: HistoryItem[] = Array.from({ length: 60 }, (_, i) => ({ commit: `c${i}`.padEnd(8, "0"), date: "2026-12-24", subject: `commit ${i}`, diff: diffBaselines(null, many) }))
    const html = renderReport({ generatedAt: "2026-12-24T12:00:00Z", commit: "abc", branch: "main", baseline: many, history, runs: Array.from({ length: 100 }, (_, i) => run(i + 1)) })
    expect(html.match(/<tr><td>2026-12-24 10:/g)).toHaveLength(LIMITS.runs)
    expect(html.match(/commit \d+</g)).toHaveLength(LIMITS.history)
    expect(html).toContain(`… ${300 - LIMITS.filesPerRule} more`)
    expect(html.length).toBeLessThan(400_000)
  })

  it("shows the newest run first, escapes findings and summarizes the baseline", () => {
    const html = renderReport({
      generatedAt: "2026-12-24T12:00:00Z",
      commit: "abc",
      branch: "main",
      baseline: base([entry("let_underscore_must_use", "src/a.rs", 2, "initial baseline"), entry("todo", "src/b.rs")]),
      history: [{ commit: "1234567890", date: "2026-12-24", subject: "Fix <silent> errors", diff: { added: [], removed: [{ entry: entry("todo", "src/c.rs"), delta: 1 }] } }],
      runs: [run(0), run(5)],
    })
    expect(html.indexOf("10:05")).toBeLessThan(html.indexOf("10:00"))
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;")
    expect(html).not.toContain("<script>x")
    expect(html).toContain("Fix &lt;silent&gt; errors")
    expect(html).toContain('<td class="num fixed">−1</td>')
    expect(html).toContain('<div class="big">3</div>accepted findings in the baseline')
    expect(html).toContain('<span class="reason">initial baseline</span>')
  })
})
