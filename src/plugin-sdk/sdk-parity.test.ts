import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import * as commentedJson from "@/lib/commented-json"
import * as sdk from "./index"

const REPO_ROOT = path.resolve(__dirname, "../..")
const PY_SDK_DIR = "plugins-python/llm_wiki_plugin_sdk"

function findPython(): string | null {
  for (const exe of ["python", "python3"]) {
    try {
      const version = execFileSync(exe, ["-c", "import sys; print(sys.version_info >= (3, 9))"], { encoding: "utf8", stdio: "pipe" })
      if (version.trim() === "True") return exe
    } catch {
      // Try the next name.
    }
  }
  return null
}

const PYTHON = findPython()
const PYTHON_ENV = { ...process.env, PYTHONNOUSERSITE: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" }

function snake(name: string): string {
  return name.replace(/([A-Z])/g, "_$1").toLowerCase()
}

function readPySdk(): string {
  return fs
    .readdirSync(path.join(REPO_ROOT, PY_SDK_DIR))
    .filter((f) => f.endsWith(".py") && f !== "fake_plugin_host.py")
    .map((f) => readText(`${PY_SDK_DIR}/${f}`))
    .join("\n")
}

function readText(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8")
}

function hasDotnet(): boolean {
  try {
    execFileSync("dotnet", ["--version"], { stdio: "pipe" })
    return true
  } catch {
    return false
  }
}

const CS_SDK_DIR = "plugins-dotnet/LlmWiki.PluginSdk"

function readCsSdk(): string {
  return fs
    .readdirSync(path.join(REPO_ROOT, CS_SDK_DIR))
    .filter((f) => f.endsWith(".cs") && f !== "FakePluginHost.cs")
    .map((f) => readText(`${CS_SDK_DIR}/${f}`))
    .join("\n")
}

function pascal(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

// Each host RPC "group.member" is ctx.group.member(...) in TypeScript and context.Group.MemberAsync(...) in C#.
function expectedCsMember(method: string): string {
  const [group, member] = method.split(".")
  return `${pascal(group)}.${pascal(member)}Async`
}

// TS runtime exports whose C# twin has the same name in PascalCase (async helpers add "Async").
const SHARED_FREE_FUNCTIONS: Array<{ ts: string; cs: string }> = [
  { ts: "slugify", cs: "WikiTextHelpers.Slugify" },
  { ts: "contentVersionHex", cs: "WikiTextHelpers.ContentVersionHex" },
  { ts: "upsertOwnedSection", cs: "WikiTextHelpers.UpsertOwnedSection" },
  { ts: "upsertHeaderOwnedSection", cs: "WikiTextHelpers.UpsertHeaderOwnedSection" },
  { ts: "stripOwnedSectionMarkers", cs: "WikiTextHelpers.StripOwnedSectionMarkers" },
  { ts: "parseCommentedJson", cs: "CommentedJson.ParseCommentedJson" },
  { ts: "stringifyCommentedJson", cs: "CommentedJson.StringifyCommentedJson" },
  { ts: "extractJsonComments", cs: "CommentedJson.ExtractJsonComments" },
  { ts: "stripJsonComments", cs: "CommentedJson.StripJsonComments" },
  { ts: "formatCommentBlock", cs: "CommentedJson.FormatCommentBlock" },
  { ts: "ensureCommentHeaderOnRawJson", cs: "CommentedJson.EnsureCommentHeaderOnRawJson" },
  { ts: "readCommonConnectorConfig", cs: "ConnectorHelpers.ReadCommonConnectorConfig" },
  { ts: "normalizeFolderEntries", cs: "ConnectorHelpers.NormalizeFolderEntries" },
  { ts: "readConfiguredFolders", cs: "ConnectorHelpers.ReadConfiguredFolders" },
  { ts: "requireConfiguredFolders", cs: "ConnectorHelpers.RequireConfiguredFolders" },
  { ts: "requireConfiguredFolder", cs: "ConnectorHelpers.RequireConfiguredFolder" },
  { ts: "discoverFoldersMatching", cs: "ConnectorHelpers.DiscoverFoldersMatchingAsync" },
  { ts: "splitCsvList", cs: "ConnectorHelpers.SplitCsvList" },
  { ts: "parseSourceSubmitCounts", cs: "ConnectorHelpers.ParseSourceSubmitCounts" },
  { ts: "submitConnectorBatch", cs: "ConnectorHelpers.SubmitConnectorBatchAsync" },
]

// TS-only exports with a reason, so new exports must be mirrored or listed here on purpose.
const TS_ONLY_EXPORTS = new Set([
  "definePlugin", // C# plugins implement ILlmWikiPlugin instead.
  "startPluginWorker", // C# plugins call new PluginWorkerHost(plugin).RunAsync().
  "parseFrontmatter", // C# plugins use a YAML library of their choice.
  "extractOwnedSections", // Host-side merge helper; plugins only write their own section.
  "restoreOwnedSections", // Host-side merge helper; plugins only write their own section.
])

const SHARED_TYPE_NAMES = [
  "PluginConfigurationError:PluginConfigurationException",
  "PluginRunContext",
  "PluginCommandOutput",
  "PluginHealthStatus",
  "PluginPageRead",
  "PluginRecentChange",
  "PluginIndexEntry",
  "PluginMediaWriteResult",
  "PluginModelResult",
  "PluginChange",
  "PluginChangeReceipt",
  "PluginSourceRecord",
  "PluginSourceBatchRequest",
  "PluginSourceBatchResult",
  "PluginSourceReceipt",
  "PluginTriageCandidate",
  "PluginTriageDecision",
  "PluginTriageRequest",
  "PluginTriageVerdict",
  "PluginStagingItem",
  "PluginAttachmentResult",
  "PluginManagedFile",
  "PluginFolderEntry",
  "CommonConnectorConfig",
  "ExtractedJsonComments",
]

describe("TypeScript, C#, and Python Plugin SDK & base library parity", () => {
  const runnerSrc = readText("src/worker/plugin-runner.ts")
  const tsSdkSrc = readText("src/plugin-sdk/index.ts")
  const csSdkSrc = readCsSdk()
  const csFakeHostSrc = readText(`${CS_SDK_DIR}/FakePluginHost.cs`)
  const pySdkSrc = readPySdk()
  const pyFakeHostSrc = readText(`${PY_SDK_DIR}/fake_plugin_host.py`)
  const pyInitSrc = readText(`${PY_SDK_DIR}/__init__.py`)

  const hostMethods = [...runnerSrc.matchAll(/peer\.handle\("([^"]+)"/g)]
    .map((m) => m[1])
    .filter((m) => m !== "run.finish")

  it("names every host RPC the same way: ctx.group.member in TypeScript, context.Group.MemberAsync in C#", () => {
    expect(hostMethods.length).toBeGreaterThanOrEqual(20)
    for (const method of hostMethods) {
      const [group, member] = method.split(".")
      const csMember = expectedCsMember(method)
      expect(tsSdkSrc, `TS SDK does not send "${method}"`).toContain(`"${method}"`)
      expect(csSdkSrc, `C# SDK does not send "${method}"`).toContain(`"${method}"`)
      expect(csFakeHostSrc, `C# FakePluginHost does not answer "${method}"`).toContain(`"${method}"`)
      expect(tsSdkSrc, `TS PluginRunContext missing ctx.${group}.${member}`).toMatch(
        new RegExp(`\\n\\s+${group}: \\{[\\s\\S]*?\\n\\s+${member}[<(:]`),
      )
      expect(csSdkSrc, `C# PluginRunContext missing context.${csMember}`).toContain(
        `public Plugin${pascal(group)}Service ${pascal(group)} { get; }`,
      )
      expect(csSdkSrc, `C# Plugin${pascal(group)}Service missing ${pascal(member)}Async`).toMatch(
        new RegExp(`class Plugin${pascal(group)}Service[\\s\\S]*?\\s${pascal(member)}Async\\(`),
      )
      expect(pySdkSrc, `Python SDK does not send "${method}"`).toContain(`"${method}"`)
      expect(pyFakeHostSrc, `Python FakePluginHost does not answer "${method}"`).toContain(`"${method}"`)
      expect(pySdkSrc, `Python PluginRunContext missing ctx.${group}`).toContain(
        `self.${group} = Plugin${pascal(group)}Service(request)`,
      )
      expect(pySdkSrc, `Python Plugin${pascal(group)}Service missing ${snake(member)}()`).toMatch(
        new RegExp(`class Plugin${pascal(group)}Service[\\s\\S]*?\\n    def ${snake(member)}\\(`),
      )
    }
  })

  it("uses the same type names in both SDKs", () => {
    for (const entry of SHARED_TYPE_NAMES) {
      const [tsName, csName = tsName] = entry.split(":")
      expect(tsSdkSrc + readText("src/lib/commented-json.ts"), `TS SDK missing type ${tsName}`).toMatch(
        new RegExp(`export (interface|type|class) ${tsName}\\b`),
      )
      expect(csSdkSrc, `C# SDK missing type ${csName}`).toMatch(
        new RegExp(`public (sealed |static )?(partial )?(record|class|interface) ${csName}\\b`),
      )
      expect(pySdkSrc, `Python SDK missing type ${tsName}`).toMatch(new RegExp(`^class ${tsName}\\b`, "m"))
      expect(pyInitSrc, `Python SDK does not export ${tsName}`).toMatch(new RegExp(`\\b${tsName}(,|$)`, "m"))
    }
  })

  it("mirrors every TypeScript helper function in C# under the same PascalCase name", async () => {
    const sdk = await import("./index")
    const tsFunctions = Object.entries(sdk)
      .filter(([, value]) => typeof value === "function" && !/^[A-Z]/.test(value.name))
      .map(([name]) => name)
      .sort()
    const mapped = new Set(SHARED_FREE_FUNCTIONS.map((f) => f.ts))
    const unmapped = tsFunctions.filter((name) => !mapped.has(name) && !TS_ONLY_EXPORTS.has(name))
    expect(unmapped, "New TS SDK exports need a C# twin in SHARED_FREE_FUNCTIONS or a reason in TS_ONLY_EXPORTS").toEqual([])

    for (const { ts, cs } of SHARED_FREE_FUNCTIONS) {
      expect(tsFunctions, `TS SDK no longer exports ${ts}`).toContain(ts)
      const [csClass, csMethod] = cs.split(".")
      expect(csMethod.replace(/Async$/, "").toLowerCase(), `${cs} is not the PascalCase form of ${ts}`).toBe(ts.toLowerCase())
      expect(csSdkSrc, `C# SDK missing ${cs}`).toMatch(
        new RegExp(`class ${csClass}\\b[\\s\\S]*?public static [^\\n]*?\\b${csMethod}(<[^>]+>)?\\(`),
      )
      expect(pySdkSrc, `Python SDK missing def ${snake(ts)}`).toMatch(new RegExp(`^def ${snake(ts)}\\(`, "m"))
      expect(pyInitSrc, `Python SDK does not export ${snake(ts)}`).toMatch(new RegExp(`\\b${snake(ts)}(,|$)`, "m"))
    }
    for (const name of ["definePlugin", "startPluginWorker"]) {
      expect(pySdkSrc, `Python SDK missing def ${snake(name)}`).toMatch(new RegExp(`^def ${snake(name)}\\(`, "m"))
    }
  })

  it("uses the same run-context property names (C# PascalCase of the TypeScript camelCase)", () => {
    const ctxBlock = /export interface PluginRunContext \{([\s\S]*?)\n\}/.exec(tsSdkSrc)?.[1] ?? ""
    const tsProps = [...ctxBlock.matchAll(/^\s{2}(?:readonly )?([a-z][A-Za-z]*)[(:]/gm)].map((m) => m[1])
    expect(tsProps.length).toBeGreaterThan(10)
    // C# passes cancellation as the CancellationToken argument of ExecuteAsync, the .NET idiom for AbortSignal.
    const languageIdioms = new Set(["signal"])
    for (const prop of tsProps.filter((p) => !languageIdioms.has(p))) {
      expect(csSdkSrc, `C# PluginRunContext missing ${pascal(prop)} (TS ctx.${prop})`).toMatch(
        new RegExp(`class PluginRunContext[\\s\\S]*?public [^\\n]*\\b${pascal(prop)}\\b`),
      )
    }
    // Python keeps ctx.signal: a threading.Event that run.cancel sets.
    for (const prop of tsProps) {
      expect(pySdkSrc, `Python PluginRunContext missing ctx.${snake(prop)} (TS ctx.${prop})`).toMatch(
        new RegExp(`class PluginRunContext[\\s\\S]*?(self\\.${snake(prop)} =|def ${snake(prop)}\\()`),
      )
    }
  })

  it("gives the same output as TypeScript in Python for the text and commented-JSON helpers", () => {
    if (!PYTHON) return
    const header = ["Rules file", "", "Comments are kept."]
    const existing = [
      "// Rules file",
      "//   indented note",
      "{",
      "  // Words to skip",
      '  "skip": ["private", ],',
      '  "rules": [',
      "    // First rule",
      '    { "id": "r1", "word": "retro" },',
      '    { "id": "r2", "url": "https://example.org/a//b/*c*/" }',
      "  ],",
      "}",
      "/* trailing note */",
    ].join("\r\n")
    const value = { skip: ["private", "draft"], rules: [{ id: "r1", word: "retro" }, { id: "r3", word: "new" }], added: "é ✓" }
    const cases = [
      { fn: "stripJsonComments", args: [existing] },
      { fn: "extractJsonComments", args: [existing] },
      { fn: "stringifyCommentedJson", args: [value, { existingText: existing }] },
      { fn: "stringifyCommentedJson", args: [value, { defaultHeader: header, propertyComments: { added: "Added later" } }] },
      { fn: "formatCommentBlock", args: [header] },
      { fn: "ensureCommentHeaderOnRawJson", args: ['{ "a": 1, }', header] },
      { fn: "ensureCommentHeaderOnRawJson", args: [existing, header] },
      { fn: "slugify", args: ["Ünïcode Title — Q4 / 2026 & a very long name that goes past forty-eight chars"] },
      { fn: "upsertOwnedSection", args: ["# Page\n\nText\n", "p", "s", "Body", null] },
      { fn: "upsertHeaderOwnedSection", args: ["Intro without heading\n", "p", "s", "Card", null] },
      { fn: "stripOwnedSectionMarkers", args: ["A <!-- LLM-WIKI:recent-start --> B <!-- x:y:END --> <!-- note -->"] },
    ]
    const tsImpl: Record<string, (...args: never[]) => unknown> = {
      stripJsonComments: commentedJson.stripJsonComments,
      extractJsonComments: commentedJson.extractJsonComments,
      stringifyCommentedJson: commentedJson.stringifyCommentedJson,
      formatCommentBlock: commentedJson.formatCommentBlock,
      ensureCommentHeaderOnRawJson: commentedJson.ensureCommentHeaderOnRawJson,
      slugify: sdk.slugify,
      upsertOwnedSection: sdk.upsertOwnedSection,
      upsertHeaderOwnedSection: sdk.upsertHeaderOwnedSection,
      stripOwnedSectionMarkers: sdk.stripOwnedSectionMarkers,
    }
    const pyOut = JSON.parse(
      execFileSync(PYTHON, ["-s", path.join(REPO_ROOT, "plugins-python/tests/parity_probe.py")], {
        input: JSON.stringify(cases),
        encoding: "utf8",
        env: PYTHON_ENV,
      }),
    ) as unknown[]
    cases.forEach((c, i) => {
      expect(pyOut[i], `Python ${c.fn} differs from TypeScript (case ${i})`).toEqual(tsImpl[c.fn](...(c.args as never[])))
    })
  }, 30_000)

  it("passes the Python SDK test suite (shared-sdk-cases.json, worker host, and meeting-notes-python)", () => {
    if (!PYTHON) return
    const output = execFileSync(PYTHON, ["-s", "-m", "unittest", "discover", "-s", "plugins-python/tests", "-v"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: PYTHON_ENV,
      stdio: "pipe",
    }).toString()
    expect(output).not.toMatch(/FAILED/)
  }, 60_000)

  it("keeps everything in one namespace per language", () => {
    for (const file of fs.readdirSync(path.join(REPO_ROOT, CS_SDK_DIR)).filter((f) => f.endsWith(".cs"))) {
      expect(readText(`${CS_SDK_DIR}/${file}`), `${file} must use namespace LlmWiki.PluginSdk`).toMatch(
        /^namespace LlmWiki\.PluginSdk;$/m,
      )
    }
  })

  it("keeps model roles and data classes aligned across TypeScript and C# SDKs", () => {
    for (const role of ["light", "medium", "heavy", "vision"]) {
      expect(tsSdkSrc, `TS SDK missing role "${role}"`).toContain(`"${role}"`)
      expect(csSdkSrc, `C# SDK missing role "${role}"`).toContain(`"${role}"`)
      expect(pySdkSrc, `Python SDK missing role "${role}"`).toContain(`"${role}"`)
    }
    for (const dataClass of ["public", "internal", "restricted"]) {
      expect(tsSdkSrc, `TS SDK missing dataClass "${dataClass}"`).toContain(`"${dataClass}"`)
      expect(csSdkSrc, `C# SDK missing dataClass "${dataClass}"`).toContain(`"${dataClass}"`)
      expect(pySdkSrc, `Python SDK missing dataClass "${dataClass}"`).toContain(`"${dataClass}"`)
    }
  })

  it("passes the C# LlmWiki.PluginTests suite (shared-sdk-cases.json, LlmWiki.Mail, and C# Outlook plugins)", () => {
    if (!hasDotnet()) return
    const output = execFileSync(
      "dotnet",
      [
        "run",
        "--project",
        path.join(REPO_ROOT, "plugins-dotnet/LlmWiki.PluginTests/LlmWiki.PluginTests.csproj"),
        "-c",
        "Release",
        "--nologo",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" },
    )
    expect(output).toContain("ok  shared cross-SDK JSON test cases")
    expect(output).toContain("ok  MailCleaner")
    expect(output).toContain("ok  OutlookConnectorPlugin")
    expect(output).toContain("ok  OutlookMeetingsPlugin")
    expect(output).toContain("ok  OutlookPeoplePlugin")
  }, 60_000)
})
