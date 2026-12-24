import { describe, expect, it } from "vitest"
import { cargoJobs, changedArgs, checkHelpText, formatCheckReport, fullAdvice, laneGroups, matchesAny, parseCheckArgs, planSteps, validateChecks, verifyFullPass } from "./checks.mjs"
import type { Checks } from "./checks.mjs"

const checks: Checks = {
  levels: ["quick", "standard", "full"],
  fullLevel: "full",
  fullSince: "origin/main",
  fullWhen: [
    { path: "src-tauri/Cargo.lock", why: "dependency change" },
    { path: "src-tauri/capabilities/", why: "permission change" },
  ],
  steps: [
    { name: "typecheck", levels: ["quick", "standard", "full"], command: ["npm", "run", "typecheck"] },
    { name: "rust-tests", levels: ["standard"], when: ["src-tauri/"], command: ["npm", "run", "test:rust"] },
    { name: "release-build", levels: ["full"], command: ["npm", "run", "build:release"] },
    { name: "clippy", levels: ["standard", "full"], when: ["src-tauri/"], command: ["npm", "run", "lint:rust"] },
  ],
}

describe("parseCheckArgs", () => {
  it("defaults to the first level and rejects unknown levels and flags", () => {
    expect(parseCheckArgs([], checks)).toEqual({ options: { level: "quick", plan: false, keepGoing: false, since: null, help: false, verifyFull: false } })
    expect(parseCheckArgs(["--verify-full"], checks)).toMatchObject({ options: { verifyFull: true } })
    expect(parseCheckArgs(["--level=standard", "--plan", "--since=HEAD~2"], checks)).toMatchObject({ options: { level: "standard", plan: true, since: "HEAD~2" } })
    expect(parseCheckArgs(["--level=nightly"], checks)).toEqual({ error: 'unknown level "nightly" (known: quick, standard, full)' })
    expect(parseCheckArgs(["--fast"], checks)).toEqual({ error: 'unknown argument "--fast" (see --help)' })
  })
})

describe("validateChecks", () => {
  it("accepts the example and names each problem", () => {
    expect(validateChecks(checks)).toEqual([])
    expect(validateChecks(undefined)).toEqual(['checks needs a non-empty "levels" array'])
    const bad = { levels: ["quick"], fullLevel: "full", steps: [{ name: "a", levels: ["nightly"], command: [] }, { name: "a", levels: ["quick"], command: ["x"] }] }
    expect(validateChecks(bad)).toEqual([
      'step "a": "command" must be a non-empty array of strings',
      'step "a": unknown level "nightly"',
      'step "a": needs a unique name',
      'fullLevel: unknown level "full"',
    ])
  })
})

describe("matchesAny", () => {
  it("matches folder prefixes and exact files only", () => {
    expect(matchesAny("src-tauri/src/lib.rs", ["src-tauri/"])).toBe(true)
    expect(matchesAny("src-tauri-old/x.rs", ["src-tauri/"])).toBe(false)
    expect(matchesAny("src-tauri/Cargo.lock", ["src-tauri/Cargo.lock"])).toBe(true)
    expect(matchesAny("src-tauri/Cargo.lock.bak", ["src-tauri/Cargo.lock"])).toBe(false)
  })
})

describe("planSteps", () => {
  it("skips a step whose paths did not change and says why", () => {
    const plan = planSteps(checks, "standard", new Set(["src/App.tsx"]))
    expect(plan.map((p) => [p.step.name, p.run, p.why])).toEqual([
      ["typecheck", true, "always"],
      ["rust-tests", false, "no changes in src-tauri/"],
      ["clippy", false, "no changes in src-tauri/"],
    ])
  })

  it("runs it when a matching file changed", () => {
    const plan = planSteps(checks, "standard", new Set(["src-tauri/src/lib.rs"]))
    expect(plan[1]).toMatchObject({ run: true, why: "src-tauri/src/lib.rs changed" })
  })

  it("ignores path filters on the full level", () => {
    expect(planSteps(checks, "full", new Set()).every((p) => p.run)).toBe(true)
  })
})

describe("changedArgs", () => {
  const rust = { under: "src-tauri/src/", style: "rust-module" as const }

  it("turns changed Rust files into module filters for cargo test", () => {
    const changed = new Set(["src-tauri/src/agent/session.rs", "src-tauri/src/commands/mod.rs", "src-tauri/src/ipc_tests.rs", "src/App.tsx", "src-tauri/src/agent/README.md"])
    expect(changedArgs(rust, changed)).toEqual(["agent::session", "commands", "ipc_tests"])
  })

  it("runs everything when the crate root changed or nothing is known", () => {
    expect(changedArgs(rust, new Set(["src-tauri/src/agent/session.rs", "src-tauri/src/lib.rs"]))).toBeNull()
    expect(changedArgs(rust, null)).toBeNull()
  })

  it("passes changed file paths in path style", () => {
    expect(changedArgs({ under: "src/", style: "path" }, new Set(["src/b.ts", "src-tauri/x.rs", "src/a.ts"]))).toEqual(["src/a.ts", "src/b.ts"])
  })

  it("adds the filters to a planned step, but not on the full level", () => {
    const withArgs: Checks = { ...checks, steps: [{ name: "rust-changed", levels: ["quick", "full"], when: ["src-tauri/"], changedArgs: rust, command: ["cargo", "test", "--"] }] }
    const changed = new Set(["src-tauri/src/agent/session.rs"])
    expect(planSteps(withArgs, "quick", changed)[0]).toMatchObject({ run: true, args: ["agent::session"], why: "src-tauri/src/agent/session.rs changed (agent::session)" })
    expect(planSteps(withArgs, "full", changed)[0]).toMatchObject({ run: true, args: [] })
    expect(planSteps(withArgs, "quick", new Set(["src-tauri/Cargo.toml"]))[0]).toMatchObject({ run: true, args: [] })
  })
})

describe("laneGroups", () => {
  it("groups steps by lane in config order; steps without a lane share one", () => {
    const laned: Checks = {
      levels: ["standard"],
      steps: [
        { name: "typecheck", levels: ["standard"], lane: "ts", command: ["x"] },
        { name: "clippy", levels: ["standard"], lane: "rust", command: ["x"] },
        { name: "tests", levels: ["standard"], lane: "ts", command: ["x"] },
        { name: "rust-tests", levels: ["standard"], lane: "rust", command: ["x"] },
        { name: "other", levels: ["standard"], command: ["x"] },
      ],
    }
    expect(laneGroups(planSteps(laned, "standard", null))).toEqual([
      { lane: "ts", indexes: [0, 2] },
      { lane: "rust", indexes: [1, 3] },
      { lane: "main", indexes: [4] },
    ])
  })
})

describe("cargoJobs", () => {
  it("leaves a quarter of the cores free on auto, and at least one job", () => {
    expect(cargoJobs("auto", 28)).toBe(21)
    expect(cargoJobs("auto", 1)).toBe(1)
    expect(cargoJobs(8, 28)).toBe(8)
    expect(cargoJobs(undefined, 28)).toBeNull()
  })

  it("rejects a bad setting", () => {
    expect(validateChecks({ ...checks, cargoJobs: 0 })).toEqual(['cargoJobs: use "auto" or a whole number above 0'])
    expect(validateChecks({ ...checks, steps: [{ name: "a", levels: ["quick"], lane: "", command: ["x"] }] })).toEqual(['step "a": "lane" must be a name'])
  })
})

describe("verifyFullPass", () => {
  const head = "a".repeat(40)

  it("passes only for a full pass on exactly HEAD with no uncommitted changes", () => {
    expect(verifyFullPass({ lastFull: head, head, dirty: false })).toEqual({ ok: true, message: "the full level passed on HEAD aaaaaaaa" })
    expect(verifyFullPass({ lastFull: head, head, dirty: true }).ok).toBe(false)
    expect(verifyFullPass({ lastFull: "b".repeat(40), head, dirty: false })).toEqual({ ok: false, message: "the full level last passed on bbbbbbbb, not on HEAD aaaaaaaa; run it again" })
    expect(verifyFullPass({ lastFull: null, head, dirty: false }).message).toBe("the full level never passed here; run it first")
    expect(verifyFullPass({ lastFull: head, head: null, dirty: false }).ok).toBe(false)
  })

  it("still passes when later commits only changed the report", () => {
    const later = "c".repeat(40)
    expect(verifyFullPass({ lastFull: head, head: later, dirty: false, codeChangedSinceFull: false })).toEqual({ ok: true, message: "the full level passed on aaaaaaaa; only the report changed since" })
    expect(verifyFullPass({ lastFull: head, head: later, dirty: false, codeChangedSinceFull: true }).ok).toBe(false)
  })
})

describe("fullAdvice", () => {
  it("lists each trigger that changed with its reason", () => {
    expect(fullAdvice(checks, new Set(["src-tauri/Cargo.lock", "src/App.tsx", "src-tauri/capabilities/default.json"]))).toEqual([
      { path: "src-tauri/Cargo.lock", why: "dependency change" },
      { path: "src-tauri/capabilities/default.json", why: "permission change" },
    ])
    expect(fullAdvice(checks, new Set(["src/App.tsx"]))).toEqual([])
  })
})

describe("formatCheckReport", () => {
  const cli = "node scripts/quality/check.mjs"

  it("puts the status first and advises the full level when a trigger changed", () => {
    const text = formatCheckReport({
      level: "standard",
      results: [
        { name: "typecheck", status: "ok", minutes: 0.5 },
        { name: "rust-tests", status: "skip", detail: "no changes in src-tauri/" },
      ],
      advice: [{ path: "src-tauri/Cargo.lock", why: "dependency change" }],
      base: "e08cfce6",
      checks,
      cli,
      plan: false,
    })
    expect(text.split("\n")).toEqual([
      "check standard: PASS 1 steps, 1 skipped, 0.5 min (changes since e08cfce6)",
      "  ok    typecheck 0.5 min",
      "  skip  rust-tests  no changes in src-tauri/",
      "full advised: src-tauri/Cargo.lock changed (dependency change)",
      `next: run the full level before pushing or deploying: ${cli} --level=full`,
    ])
  })

  it("names the first failed step as the next step", () => {
    const text = formatCheckReport({
      level: "quick",
      results: [
        { name: "typecheck", status: "fail", minutes: 0.2, detail: "exit 2, log x.log" },
        { name: "lint", status: "not-run" },
      ],
      advice: [],
      base: "HEAD",
      checks,
      cli,
      plan: false,
    })
    expect(text).toContain("check quick: FAIL 1 steps")
    expect(text).toContain("  FAIL  typecheck 0.2 min  exit 2, log x.log")
    expect(text).toContain(`next: fix typecheck (log above), then rerun: ${cli} --level=quick`)
  })

  it("in plan mode lists the steps to run and still points to the full level when advised", () => {
    const text = formatCheckReport({
      level: "quick",
      results: [{ name: "typecheck", status: "not-run", detail: "always" }],
      advice: [{ path: "src-tauri/build.rs", why: "build script changed" }],
      base: "HEAD",
      checks,
      cli,
      plan: true,
    })
    expect(text.split("\n")).toEqual([
      "check quick: PLAN 1 steps, 0 skipped (changes since HEAD)",
      "  run   typecheck  always",
      "full advised: src-tauri/build.rs changed (build script changed)",
      `next: run the full level before pushing or deploying: ${cli} --level=full`,
    ])
  })

  it("reports wall-clock time when lanes ran side by side", () => {
    const text = formatCheckReport({
      level: "standard",
      results: [
        { name: "tests", status: "ok", minutes: 2 },
        { name: "rust-tests", status: "ok", minutes: 3 },
      ],
      advice: [],
      base: "HEAD",
      checks,
      cli,
      plan: false,
      wallMinutes: 3.1,
    })
    expect(text.split("\n")[0]).toBe("check standard: PASS 2 steps, 0 skipped, 3.1 min (changes since HEAD)")
  })

  it("does not advise the full level on the full level itself", () => {
    const text = formatCheckReport({ level: "full", results: [], advice: [{ path: "src-tauri/Cargo.lock", why: "x" }], base: "HEAD", checks, cli, plan: false })
    expect(text).not.toContain("full advised")
    expect(text).toContain("next: none")
  })
})

describe("checkHelpText", () => {
  it("lists the steps per level and marks path-filtered ones", () => {
    const help = checkHelpText(checks, "check")
    expect(help).toContain("  standard   typecheck, rust-tests*, clippy*")
    expect(help).toContain("  full       typecheck, release-build, clippy")
  })
})
