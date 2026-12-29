import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { docsCheckedLines, formatDocsSync, matchPath, ruleStates, validateDocsMap } from "./docs-sync.mjs"

const rules = [
  { id: "plugin-api", code: ["src/plugin-sdk/", "src/worker/plugin-*"], docs: ["docs/plugins/"] },
  { id: "checks", code: ["scripts/quality/"], docs: ["scripts/quality/README.md"] },
]

describe("matchPath", () => {
  it("matches folders, name prefixes and exact files", () => {
    expect(matchPath("src/plugin-sdk/index.ts", "src/plugin-sdk/")).toBe(true)
    expect(matchPath("src/worker/plugin-runner.ts", "src/worker/plugin-*")).toBe(true)
    expect(matchPath("src/worker/main.ts", "src/worker/plugin-*")).toBe(false)
    expect(matchPath("AGENTS.md", "AGENTS.md")).toBe(true)
    expect(matchPath("AGENTS.md.bak", "AGENTS.md")).toBe(false)
  })
})

describe("validateDocsMap", () => {
  it("accepts the repository's map and names each problem", () => {
    expect(validateDocsMap(JSON.parse(readFileSync("quality/docs-map.json", "utf8")))).toEqual([])
    expect(validateDocsMap({})).toEqual(['docs map needs a "rules" list'])
    expect(validateDocsMap({ rules: [{ id: "a", code: [], docs: ["x"] }, { id: "a", code: ["y"], docs: ["x"] }] })).toEqual([
      'rule "a": "code" must be a non-empty list of paths',
      'rule "a": needs a unique id of lowercase letters, digits and dashes',
    ])
  })
})

describe("docsCheckedLines", () => {
  it("reads rule ids and reasons, and ignores reasons that are too short", () => {
    const reasons = docsCheckedLines(["Fix a bug\n\nDocs-checked: plugin-api - only renamed a private helper\nDocs-checked: checks - n/a"])
    expect([...reasons]).toEqual([["plugin-api", "only renamed a private helper"]])
  })
})

describe("ruleStates", () => {
  it("leaves out rules whose code did not change, and tests and Markdown files", () => {
    expect(ruleStates(rules, ["src/App.tsx", "src/plugin-sdk/index.test.ts", "scripts/quality/README.md"], new Map())).toEqual([])
  })

  it("is open when code changed without a doc change or a reason", () => {
    expect(ruleStates(rules, ["src/plugin-sdk/index.ts"], new Map())).toEqual([expect.objectContaining({ status: "open", code: ["src/plugin-sdk/index.ts"] })])
  })

  it("is settled by a changed doc of the same rule", () => {
    expect(ruleStates(rules, ["src/plugin-sdk/index.ts", "docs/plugins/host-apis.md"], new Map())[0]).toMatchObject({ status: "updated", note: "docs/plugins/host-apis.md" })
    expect(ruleStates(rules, ["src/plugin-sdk/index.ts", "scripts/quality/README.md"], new Map())[0]).toMatchObject({ status: "open" })
  })

  it("is settled by a reason for the rule or for all rules", () => {
    const one = docsCheckedLines(["Docs-checked: plugin-api - only renamed a private helper"])
    const all = docsCheckedLines(["Docs-checked: all - formatting only, no behaviour changed"])
    expect(ruleStates(rules, ["src/plugin-sdk/index.ts", "scripts/quality/run.mjs"], one).map((s) => s.status)).toEqual(["checked", "open"])
    expect(ruleStates(rules, ["src/plugin-sdk/index.ts", "scripts/quality/run.mjs"], all).map((s) => s.status)).toEqual(["checked", "checked"])
  })
})

describe("formatDocsSync", () => {
  it("fails on open rules and says how to settle the first one", () => {
    const text = formatDocsSync({ states: ruleStates(rules, ["src/plugin-sdk/index.ts"], new Map()), scope: "this commit" })
    expect(text).toContain("docs-sync: FAIL 1 rules touched, 1 open (this commit)")
    expect(text).toContain("OPEN    plugin-api: src/plugin-sdk/index.ts changed; read docs/plugins/")
    expect(text).toContain('"Docs-checked: plugin-api - <why no doc change is needed>"')
  })

  it("lists uncommitted work without failing", () => {
    const text = formatDocsSync({ states: [], pending: ruleStates(rules, ["scripts/quality/run.mjs"], new Map()), scope: "commits not yet pushed" })
    expect(text).toContain("docs-sync: PASS 0 rules touched, 0 open")
    expect(text).toContain("to do   checks (uncommitted): scripts/quality/run.mjs changed; read scripts/quality/README.md")
  })
})
