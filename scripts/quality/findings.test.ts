import { describe, expect, it } from "vitest"
import { ADAPTERS, fromCargo, fromFindingsJson, fromOxlint, fromSarif } from "./adapters.mjs"
import { applyBaseline, buildBaseline, firstLine, outcomeOf, pruneBaseline } from "./findings.mjs"

const finding = (over: Partial<{ tool: string; rule: string; path: string; message: string; severity: string; line: number }> = {}) => ({
  tool: "oxlint",
  rule: "typescript(no-floating-promises)",
  path: "src/a.ts",
  message: "Promises must be awaited",
  severity: "error",
  ...over,
})
const today = "2026-12-23"

describe("firstLine", () => {
  it("returns the first non-blank trimmed line", () => {
    expect(firstLine("\n  first \nsecond")).toBe("first")
    expect(firstLine("")).toBe("")
  })
})

describe("outcomeOf", () => {
  it("uses tool severity unless the policy overrides it", () => {
    expect(outcomeOf(finding(), {})).toBe("block")
    expect(outcomeOf(finding({ severity: "warning" }), {})).toBe("review")
    expect(outcomeOf(finding({ severity: "warning", tool: "cargo", rule: "clippy::let_underscore_must_use" }), { block: ["clippy::let_underscore_must_use"] })).toBe("block")
    expect(outcomeOf(finding({ tool: "cargo", rule: "clippy::too_many_lines" }), { report: ["cargo:clippy::too_many_lines"] })).toBe("report")
  })
})

describe("applyBaseline", () => {
  const baseline = buildBaseline([finding(), finding({ line: 9 })])

  it("accepts known findings regardless of line and path separator", () => {
    const result = applyBaseline([finding({ line: 40 }), finding({ path: "src\\a.ts", line: 41 })], baseline, { today })
    expect(result.accepted).toHaveLength(2)
    expect(result.new.block).toEqual([])
    expect(result.resolved).toEqual([])
  })

  it("blocks an extra occurrence beyond the accepted count", () => {
    const result = applyBaseline([finding(), finding(), finding({ line: 3 })], baseline, { today })
    expect(result.accepted).toHaveLength(2)
    expect(result.new.block).toHaveLength(1)
    expect(result.new.block[0].line).toBe(3)
  })

  it("reports resolved occurrences without failing", () => {
    const result = applyBaseline([], baseline, { today })
    expect(result.resolved).toEqual([expect.objectContaining({ count: 2 })])
    expect(pruneBaseline(baseline, result.resolved).findings).toEqual([])
  })

  it("stops suppressing on the expiry date", () => {
    const dated = { version: 1 as const, findings: [{ ...baseline.findings[0], expires: "2026-12-23", reason: "refactor importer" }] }
    expect(applyBaseline([finding()], dated, { today: "2026-12-22" }).accepted).toHaveLength(1)
    const due = applyBaseline([finding()], dated, { today })
    expect(due.new.block).toHaveLength(1)
    expect(due.expired).toEqual([expect.objectContaining({ reason: "refactor importer" })])
  })

  it("separates review and report-only findings", () => {
    const result = applyBaseline(
      [finding({ severity: "warning", rule: "x" }), finding({ tool: "cargo", rule: "clippy::too_many_lines" })],
      { version: 1, findings: [] },
      { today, policy: { report: ["clippy::too_many_lines"] } },
    )
    expect(result.new.review).toHaveLength(1)
    expect(result.new.report).toHaveLength(1)
    expect(result.new.block).toHaveLength(0)
  })
})

describe("buildBaseline", () => {
  it("counts duplicates and keeps reasons from the previous baseline", () => {
    const previous = { version: 1 as const, findings: [{ ...buildBaseline([finding()]).findings[0], reason: "known", expires: "2027-01-31" }] }
    const next = buildBaseline([finding(), finding(), finding({ rule: "other" })], previous)
    expect(next.findings).toEqual([
      { tool: "oxlint", rule: "other", path: "src/a.ts", message: "Promises must be awaited", count: 1 },
      { tool: "oxlint", rule: "typescript(no-floating-promises)", path: "src/a.ts", message: "Promises must be awaited", count: 2, reason: "known", expires: "2027-01-31" },
    ])
  })

  it("stamps the given reason and expiry on new entries only", () => {
    const previous = buildBaseline([finding()], undefined, { reason: "initial" })
    const next = buildBaseline([finding(), finding({ path: "src/b.ts" })], previous, { reason: "ADR-7", expires: "2027-03-01", today })
    expect(next.findings.map((e) => [e.path, e.reason, e.expires])).toEqual([
      ["src/a.ts", "initial", undefined],
      ["src/b.ts", "ADR-7", "2027-03-01"],
    ])
  })

  it("replaces the reason of an expired entry that is accepted again", () => {
    const previous = buildBaseline([finding()], undefined, { reason: "old", expires: "2026-12-01" })
    const next = buildBaseline([finding()], previous, { reason: "new", expires: "2027-06-01", today })
    expect(next.findings[0]).toMatchObject({ reason: "new", expires: "2027-06-01" })
  })
})

describe("fromOxlint", () => {
  it("maps diagnostics and treats a tsconfig error as a tool failure", () => {
    const out = fromOxlint(
      JSON.stringify({
        diagnostics: [
          { code: "typescript(no-floating-promises)", message: "Promises must be awaited.", severity: "error", filename: "src/a.ts", labels: [{ span: { line: 4 } }] },
          { code: "typescript(tsconfig-error)", message: "Invalid tsconfig", help: "Option 'baseUrl' has been removed.", severity: "error", filename: "tsconfig.json" },
        ],
      }),
    )
    expect(out.findings).toEqual([
      { tool: "oxlint", rule: "typescript(no-floating-promises)", path: "src/a.ts", message: "Promises must be awaited.", severity: "error", line: 4 },
    ])
    expect(out.failures[0]).toContain("baseUrl")
  })

  it("fails on output that is not oxlint JSON", () => {
    expect(fromOxlint("Segmentation fault").failures).toHaveLength(1)
    expect(fromOxlint("{}").failures).toHaveLength(1)
  })

  it("names unused disable directives, which oxlint reports without a code", () => {
    const out = fromOxlint(JSON.stringify({ diagnostics: [{ message: "Unused eslint-disable directive (no problems were reported).", severity: "error", filename: "src/b.ts" }] }))
    expect(out.findings[0].rule).toBe("unused-disable-directive")
  })
})

describe("fromCargo", () => {
  const msg = (message: object) => JSON.stringify({ reason: "compiler-message", message })
  const span = { file_name: "src\\lib.rs", line_start: 10, column_start: 5, is_primary: true }
  const lint = { level: "warning", message: "non-binding `let` on a result", code: { code: "clippy::let_underscore_must_use" }, spans: [span] }
  const done = (success: boolean) => JSON.stringify({ reason: "build-finished", success })

  it("maps lints and drops duplicate test-build reports; paths stay relative to the crate", () => {
    const out = fromCargo([msg(lint), msg(lint), msg({ level: "warning", message: "2 warnings emitted", spans: [] }), done(true)].join("\n"))
    expect(out.findings).toEqual([
      { tool: "cargo", rule: "clippy::let_underscore_must_use", path: "src/lib.rs", message: "non-binding `let` on a result", severity: "warning", line: 10 },
    ])
    expect(out.failures).toEqual([])
  })

  it("reports compile errors and missing output as failures", () => {
    const compileError = fromCargo([msg({ level: "error", message: "cannot find value `x`", spans: [span] }), done(false)].join("\n"))
    expect(compileError.failures[0]).toContain("cannot find value")
    expect(fromCargo("").failures).toEqual(["cargo: no build-finished message (did the command run?)"])
  })

  it("treats a coded compiler error (E0514 stale artifact, E0308 type error) as a failure, not a finding", () => {
    const stale = { level: "error", message: "found crate `tauri_build` compiled by an incompatible version of rustc", code: { code: "E0514" }, spans: [span] }
    const out = fromCargo([msg(stale), done(false)].join("\n"))
    expect(out.findings).toEqual([])
    expect(out.failures).toEqual(["cargo: src\\lib.rs:10 E0514 found crate `tauri_build` compiled by an incompatible version of rustc"])
  })

  it("does not call a failed build clean when only deny-level lints failed it", () => {
    const denied = fromCargo([msg({ ...lint, level: "error" }), done(false)].join("\n"))
    expect(denied.failures).toEqual([])
    expect(denied.findings[0].severity).toBe("error")
  })
})

describe("fromSarif", () => {
  const sarif = (results: object[]) => JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "ruff" } }, results }] })

  it("maps results with relative and file: URIs, levels and lines", () => {
    const out = fromSarif(
      sarif([
        { ruleId: "F401", level: "error", message: { text: "`os` imported but unused" }, locations: [{ physicalLocation: { artifactLocation: { uri: "app/main.py" }, region: { startLine: 3 } } }] },
        { ruleId: "E501", level: "note", message: { text: "line too long" }, locations: [{ physicalLocation: { artifactLocation: { uri: "file:///C:/repo/app/my%20file.py" } } }] },
      ]),
      "ruff",
    )
    expect(out.failures).toEqual([])
    expect(out.findings).toEqual([
      { tool: "ruff", rule: "F401", path: "app/main.py", message: "`os` imported but unused", severity: "error", line: 3 },
      { tool: "ruff", rule: "E501", path: "C:/repo/app/my file.py", message: "line too long", severity: "warning", line: undefined },
    ])
  })

  it("treats a run without results as clean and a broken log as a failure", () => {
    expect(fromSarif(JSON.stringify({ runs: [{}] }), "x")).toEqual({ findings: [], failures: [] })
    expect(fromSarif("panic!", "x").failures[0]).toContain("not SARIF")
    expect(fromSarif("{}", "x").failures).toEqual(["x: SARIF log has no runs array"])
  })
})

describe("fromFindingsJson", () => {
  it("reads our own format and validates required fields", () => {
    expect(fromFindingsJson('[{"rule":"r","path":"p","message":"m","line":2,"severity":"error"}]', "custom").findings).toEqual([
      { tool: "custom", rule: "r", path: "p", message: "m", severity: "error", line: 2 },
    ])
    expect(fromFindingsJson('[{"rule":"r"}]', "custom").failures).toEqual(["custom: finding 0 needs string rule, path and message"])
    expect(fromFindingsJson("{}", "custom").failures).toEqual(["custom: expected a JSON array of findings"])
  })

  it("is registered with every other format", () => {
    expect(Object.keys(ADAPTERS).sort()).toEqual(["cargo-json", "findings-json", "oxlint-json", "sarif"])
  })
})
