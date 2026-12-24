import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { ADAPTERS } from "./adapters.mjs"
import { buildBaseline } from "./findings.mjs"
import {
  EXIT,
  decide,
  formatText,
  githubAnnotations,
  helpText,
  listTools,
  nextStep,
  parseArgs,
  rebasePath,
  scopeBaseline,
  serializeBaseline,
  toJson,
  validateConfig,
} from "./runner.mjs"

const CLI = "node scripts/quality/run.mjs"
const tools = { known: ["oxlint", "ipc", "clippy"], defaults: ["oxlint", "ipc"] }
const today = "2026-12-23"
const finding = (over: Record<string, unknown> = {}) => ({
  tool: "oxlint",
  rule: "typescript(no-floating-promises)",
  path: "src/a.ts",
  message: "Promises must be awaited",
  severity: "error",
  ...over,
})
const opts = (argv: string[] = []) => {
  const parsed = parseArgs(argv, tools)
  if ("error" in parsed) throw new Error(parsed.error)
  return parsed.options
}
const empty = { version: 1 as const, findings: [] }

describe("parseArgs", () => {
  it("defaults to the configured tools in check mode", () => {
    expect(opts()).toMatchObject({ tools: ["oxlint", "ipc"], mode: "check", max: 30, changed: null, json: false })
  })

  it("reads values and flags", () => {
    expect(opts(["--tools=clippy", "--update-baseline", "--reason=initial baseline", "--expires=2027-01-31"])).toMatchObject({
      tools: ["clippy"],
      mode: "update",
      reason: "initial baseline",
      expires: "2027-01-31",
    })
    expect(opts(["--changed"]).changed).toBe("HEAD")
    expect(opts(["--changed=origin/main", "--max=5", "--json"])).toMatchObject({ changed: "origin/main", max: 5, json: true })
  })

  it("explains every mistake in one line", () => {
    const err = (argv: string[]) => (parseArgs(argv, tools) as { error: string }).error
    expect(err(["--tools=eslint"])).toBe('unknown tool "eslint" (known: oxlint, ipc, clippy)')
    expect(err(["--tools="])).toBe("--tools= needs at least one tool")
    expect(err(["--updat-baseline"])).toBe('unknown argument "--updat-baseline" (see --help)')
    expect(err(["--update-baseline", "--prune"])).toContain("either")
    expect(err(["--update-baseline", "--changed"])).toContain("full run")
    expect(err(["--prune", "--no-baseline"])).toContain("full run")
    expect(err(["--reason=x"])).toContain("only apply to --update-baseline")
    expect(err(["--update-baseline", "--expires=soon"])).toBe("--expires must be a date like 2027-01-31")
    expect(err(["--max=-1"])).toContain("whole number")
  })
})

describe("validateConfig", () => {
  const formats = Object.keys(ADAPTERS)

  it("accepts the repository's own config", () => {
    const config = JSON.parse(readFileSync(new URL("../../quality/config.json", import.meta.url), "utf8"))
    expect(validateConfig(config, formats)).toEqual([])
  })

  it("names each problem", () => {
    expect(validateConfig({ defaultTools: ["x"], tools: { Bad_Name: { command: "ruff", format: "csv" } } }, formats)).toEqual([
      'tool "Bad_Name": use lowercase letters, digits and dashes',
      'tool "Bad_Name": "command" must be a non-empty array of strings',
      'tool "Bad_Name": unknown format "csv" (known: oxlint-json, cargo-json, sarif, findings-json)',
      'defaultTools: unknown tool "x"',
    ])
    expect(validateConfig(null, formats)).toEqual(['config needs a "tools" object'])
  })
})

describe("rebasePath", () => {
  it("joins tool-relative paths onto the tool's directory", () => {
    expect(rebasePath("src/lib.rs", { root: "D:\\repo", cwd: "D:\\repo\\src-tauri" })).toBe("src-tauri/src/lib.rs")
    expect(rebasePath("./src/a.ts", { root: "/repo", cwd: "/repo" })).toBe("src/a.ts")
  })

  it("makes absolute paths repository-relative, ignoring drive-letter case on Windows", () => {
    expect(rebasePath("d:/repo/app/x.py", { root: "D:\\repo", cwd: "D:\\repo" })).toBe("app/x.py")
    expect(rebasePath("/repo/app/x.py", { root: "/repo", cwd: "/repo/sub" })).toBe("app/x.py")
    expect(rebasePath("/other/x.py", { root: "/repo", cwd: "/repo" })).toBe("/other/x.py")
  })
})

describe("scopeBaseline", () => {
  it("splits entries of the tools that ran from the rest", () => {
    const baseline = buildBaseline([finding(), finding({ tool: "clippy", rule: "clippy::unwrap_used" })])
    const { relevant, untouched } = scopeBaseline(baseline, new Set(["oxlint"]))
    expect(relevant.findings.map((e) => e.tool)).toEqual(["oxlint"])
    expect(untouched.map((e) => e.tool)).toEqual(["clippy"])
  })
})

describe("decide", () => {
  const baseline = buildBaseline([finding(), finding({ tool: "clippy", rule: "clippy::unwrap_used", path: "src-tauri/src/lib.rs" })])
  const base = { failures: [] as string[], baseline, policy: {}, today }

  it("passes when only accepted findings occur", () => {
    expect(decide({ ...base, findings: [finding()], options: opts(["--tools=oxlint"]) })).toMatchObject({ exitCode: EXIT.pass, write: null })
  })

  it("uses distinct exit codes for new findings and tool failures", () => {
    expect(decide({ ...base, findings: [finding(), finding({ path: "src/b.ts" })], options: opts(["--tools=oxlint"]) }).exitCode).toBe(EXIT.findings)
    expect(decide({ ...base, findings: [finding()], failures: ["oxlint: crashed"], options: opts(["--tools=oxlint"]) }).exitCode).toBe(EXIT.toolFailure)
  })

  it("--no-baseline counts every finding", () => {
    const d = decide({ ...base, findings: [finding()], options: opts(["--tools=oxlint", "--no-baseline"]) })
    expect(d.result.new.block).toHaveLength(1)
    expect(d.write).toBeNull()
  })

  it("--changed limits findings and the exit code to the changed files", () => {
    const findings = [finding(), finding({ path: "src/b.ts" }), finding({ path: "src/c.ts" })]
    const d = decide({ ...base, findings, options: opts(["--tools=oxlint", "--changed"]), changedFiles: new Set(["src/c.ts"]) })
    expect(d.result.new.block.map((f) => f.path)).toEqual(["src/c.ts"])
    expect(decide({ ...base, findings, options: opts(["--tools=oxlint", "--changed"]), changedFiles: new Set(["src/a.ts"]) }).exitCode).toBe(EXIT.pass)
  })

  it("--update-baseline rewrites only the tools that ran, with the given reason", () => {
    const d = decide({ ...base, findings: [finding(), finding({ path: "src/b.ts" })], options: opts(["--tools=oxlint", "--update-baseline", "--reason=ADR-7"]) })
    expect(d.exitCode).toBe(EXIT.pass)
    expect(d.write?.findings.map((e) => [e.tool, e.path, e.reason])).toEqual([
      ["clippy", "src-tauri/src/lib.rs", undefined],
      ["oxlint", "src/a.ts", undefined],
      ["oxlint", "src/b.ts", "ADR-7"],
    ])
  })

  it("--prune removes resolved entries and never accepts new ones", () => {
    const d = decide({ ...base, findings: [finding({ path: "src/new.ts" })], options: opts(["--tools=oxlint", "--prune"]) })
    expect(d.write?.findings.map((e) => e.tool)).toEqual(["clippy"])
  })

  it("refuses to write the baseline when a tool failed", () => {
    const d = decide({ ...base, findings: [], failures: ["oxlint: no diagnostics array in output"], options: opts(["--tools=oxlint", "--update-baseline"]) })
    expect(d).toMatchObject({ exitCode: EXIT.toolFailure, write: null })
    expect(d.message).toContain("not written")
  })
})

describe("serializeBaseline", () => {
  it("writes one finding per line in a fixed key order and stays valid JSON", () => {
    const text = serializeBaseline({ version: 1, findings: [{ expires: "2027-01-31", reason: "r1", count: 2, message: "m", path: "p", rule: "r", tool: "t" }] })
    expect(text).toBe('{\n  "version": 1,\n  "findings": [\n    {"tool":"t","rule":"r","path":"p","message":"m","count":2,"reason":"r1","expires":"2027-01-31"}\n  ]\n}\n')
    expect(JSON.parse(serializeBaseline(empty))).toEqual(empty)
  })

  it("sorts entries by tool, rule, path and message, whatever order the tools ran in", () => {
    const entry = (tool: string, rule: string, path: string) => ({ tool, rule, path, message: "m", count: 1 })
    const a = [entry("oxlint", "b", "src/z.ts"), entry("clippy", "x", "src-tauri/a.rs"), entry("oxlint", "a", "src/z.ts"), entry("Zed", "r", "p")]
    const text = serializeBaseline({ version: 1, findings: a })
    expect(serializeBaseline({ version: 1, findings: [...a].reverse() })).toBe(text)
    expect(JSON.parse(text).findings.map((e: { tool: string; rule: string }) => `${e.tool}/${e.rule}`)).toEqual(["Zed/r", "clippy/x", "oxlint/a", "oxlint/b"])
  })
})

describe("text output for agents", () => {
  const many = Array.from({ length: 4 }, (_, i) => finding({ path: `src/f${i}.ts`, line: i + 1 }))
  const d = decide({ findings: [...many, finding({ path: "src/w.ts", severity: "warning" })], failures: [], baseline: empty, policy: {}, today, options: opts(["--max=2"]) })

  it("starts with one status line, lists path:line first, caps the list, and ends with one next step", () => {
    const lines = formatText(d, [], opts(["--max=2"]), CLI).split("\n")
    expect(lines[0]).toBe("quality: FAIL 4 blocking, 1 to review, 0 report-only, 0 accepted [oxlint, ipc]")
    expect(lines[1]).toBe("BLOCK   src/f0.ts:1  oxlint:typescript(no-floating-promises)  Promises must be awaited")
    expect(lines[3]).toBe("... 3 more (--max=5 or --json)")
    expect(lines[lines.length - 1]).toMatch(/^next: fix the BLOCK findings and rerun\. Only if one is intended, accept it with: node scripts\/quality\/run\.mjs --tools=oxlint,ipc --update-baseline --reason=/)
  })

  it("points at the most urgent next step", () => {
    const o = opts()
    expect(nextStep(d, ["oxlint: crashed"], o, CLI)).toContain("TOOL FAILURE")
    const clean = decide({ findings: [], failures: [], baseline: buildBaseline([finding()]), policy: {}, today, options: o })
    expect(nextStep(clean, [], o, CLI)).toBe(`1 baseline entries no longer occur: ${CLI} --tools=oxlint,ipc --prune`)
    expect(nextStep(decide({ findings: [], failures: [], baseline: empty, policy: {}, today, options: o }), [], o, CLI)).toBe("none")
  })

  it("shows the scope of a --changed run", () => {
    const o = opts(["--changed=main"])
    expect(formatText(decide({ findings: [], failures: [], baseline: empty, policy: {}, today, options: o, changedFiles: new Set() }), [], o, CLI)).toContain(
      "(changed files since main)",
    )
  })
})

describe("JSON output", () => {
  it("has a versioned schema with counts, full new findings and the next step", () => {
    const d = decide({ findings: [finding({ line: 3 })], failures: [], baseline: empty, policy: {}, today, options: opts() })
    const json = toJson(d, [], opts(), { cli: CLI, durationsMs: { oxlint: 1200 } })
    expect(json).toMatchObject({
      schema: "quality-report/1",
      status: "fail",
      exitCode: EXIT.findings,
      counts: { failures: 0, block: 1, review: 0, report: 0, accepted: 0, expired: 0, resolved: 0 },
      durationsMs: { oxlint: 1200 },
    })
    expect(json.block[0]).toMatchObject({ path: "src/a.ts", line: 3 })
    expect(json.next).toContain("fix the BLOCK findings")
    expect(toJson(d, ["x: broken"], opts(), { cli: CLI }).status).toBe("tool-failure")
  })
})

describe("GitHub annotations", () => {
  it("escapes property separators and maps outcomes to levels", () => {
    const d = decide({
      findings: [finding({ line: 3 }), finding({ path: "src/w.ts", severity: "warning", message: "a, b: c" })],
      failures: [],
      baseline: empty,
      policy: {},
      today,
      options: opts(),
    })
    expect(githubAnnotations(d, ["clippy: build failed"])).toEqual([
      "::error title=quality tool failure::clippy: build failed",
      "::error file=src/a.ts,line=3,title=oxlint%3Atypescript(no-floating-promises)::Promises must be awaited",
      "::warning file=src/w.ts,title=oxlint%3Atypescript(no-floating-promises)::a, b: c",
    ])
  })
})

describe("help and tool list", () => {
  const config = { defaultTools: ["oxlint"], tools: { oxlint: { command: ["oxlint"], format: "oxlint-json", description: "TS lint" }, clippy: { command: ["cargo"], format: "cargo-json" } } }

  it("documents flags, outcomes and exit codes", () => {
    const help = helpText(config, CLI)
    for (const text of ["--tools=a,b", "--changed", "--update-baseline", "--reason", "--prune", "Exit codes: 0 pass, 1 new blocking findings, 2 usage or config error, 3 a tool failed"]) expect(help).toContain(text)
  })

  it("lists tools with their format and default marker", () => {
    expect(listTools(config)).toBe("oxlint (default)  [oxlint-json]  TS lint\nclippy  [cargo-json]")
  })
})
