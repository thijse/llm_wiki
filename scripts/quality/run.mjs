#!/usr/bin/env node
// @ts-check
// Quality runner CLI: runs the tools in quality/config.json and applies the baseline. See scripts/quality/README.md.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ADAPTERS } from "./adapters.mjs"
import { recordRun } from "./report.mjs"
import { EXIT, decide, formatText, githubAnnotations, helpText, listTools, parseArgs, rebasePath, serializeBaseline, toJson, validateConfig } from "./runner.mjs"

/** @typedef {import("./findings.mjs").Finding} Finding */
/** @typedef {import("./runner.mjs").Config} Config */
/** @typedef {import("./runner.mjs").ToolConfig} ToolConfig */

const CLI = "node scripts/quality/run.mjs"
const root = resolve(fileURLToPath(import.meta.url), "..", "..", "..")
const configPath = join(root, "quality", "config.json")

/** @param {string} message */
function usageError(message) {
  console.error(`quality: ${message}`)
  process.exit(EXIT.usage)
}

/**
 * @param {string[]} argv
 * @param {string} cwd
 */
function exec(argv, cwd) {
  const [cmd, ...args] = argv
  const program = cmd === "node" ? process.execPath : cmd
  // Windows needs a shell to resolve npx.cmd / cargo.exe shims.
  const windows = process.platform === "win32"
  const quote = (/** @type {string} */ a) => (windows && /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)
  const res = spawnSync(windows ? quote(program) : program, windows ? args.map(quote) : args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    shell: windows,
  })
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error }
}

/**
 * @param {string} name
 * @param {ToolConfig} tool
 * @returns {{ findings: Finding[], failures: string[] }}
 */
function runTool(name, tool) {
  const cwd = join(root, tool.cwd ?? ".")
  const res = exec(tool.command, cwd)
  if (res.error) return { findings: [], failures: [`${name}: could not start ${tool.command[0]}: ${res.error.message}`] }
  if (tool.okExitCodes && !tool.okExitCodes.includes(res.status ?? -1)) {
    return { findings: [], failures: [`${name}: exit ${res.status}: ${(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(" | ")}`] }
  }
  const out = ADAPTERS[tool.format](res.stdout, name)
  return {
    findings: out.findings.map((f) => ({ ...f, tool: name, path: rebasePath(f.path, { root, cwd }) })),
    failures: out.failures.map((f) => (f.startsWith(`${name}:`) ? f : `${name}: ${f}`)),
  }
}

/** @param {string} ref */
function changedFiles(ref) {
  const diff = exec(["git", "diff", "--name-only", ref], root)
  const untracked = exec(["git", "ls-files", "--others", "--exclude-standard"], root)
  if (diff.status !== 0) usageError(`--changed=${ref}: git diff failed: ${diff.stderr.trim()}`)
  return new Set(`${diff.stdout}\n${untracked.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
}

if (!existsSync(configPath)) usageError("missing quality/config.json")
/** @type {Config} */
const config = JSON.parse(readFileSync(configPath, "utf8"))
const problems = validateConfig(config, Object.keys(ADAPTERS))
if (problems.length > 0) usageError(`invalid quality/config.json:\n  ${problems.join("\n  ")}`)

const parsed = parseArgs(process.argv.slice(2), { known: Object.keys(config.tools), defaults: config.defaultTools })
if ("error" in parsed) usageError(parsed.error)
const { options } = /** @type {{ options: import("./runner.mjs").Options }} */ (parsed)
if (options.help) {
  console.log(helpText(config, CLI))
  process.exit(EXIT.pass)
}
if (options.listTools) {
  console.log(listTools(config))
  process.exit(EXIT.pass)
}

const baselinePath = join(root, config.baseline ?? "quality/baseline.json")
/** @type {Finding[]} */
const findings = []
/** @type {string[]} */
const failures = []
/** @type {Record<string, number>} */
const durationsMs = {}
for (const name of options.tools) {
  const started = Date.now()
  const out = runTool(name, config.tools[name])
  durationsMs[name] = Date.now() - started
  findings.push(...out.findings)
  failures.push(...out.failures)
}

const decision = decide({
  findings,
  failures,
  baseline: existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { version: 1, findings: [] },
  policy: config.policy ?? {},
  today: new Date().toISOString().slice(0, 10),
  options,
  changedFiles: options.changed ? changedFiles(options.changed) : null,
})

if (decision.write) writeFileSync(baselinePath, serializeBaseline(decision.write))
const report = toJson(decision, failures, options, { cli: CLI, durationsMs })
recordRun({
  kind: "lint",
  tools: options.tools,
  changed: options.changed,
  mode: options.mode,
  status: report.status,
  counts: report.counts,
  block: report.block.slice(0, 40),
  review: report.review.slice(0, 40),
  failures,
  durationsMs,
})
if (options.githubAnnotations || process.env.GITHUB_ACTIONS === "true") console.log(githubAnnotations(decision, failures).join("\n"))
console.log(options.json ? JSON.stringify(report, null, 2) : formatText(decision, failures, options, CLI))
process.exit(decision.exitCode)
