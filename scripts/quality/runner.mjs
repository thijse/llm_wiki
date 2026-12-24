// @ts-check
// Runner logic without I/O: arguments, path rebasing, decisions, and the text/JSON/annotation outputs.
import { applyBaseline, buildBaseline, findingKey, pruneBaseline } from "./findings.mjs"

/**
 * @typedef {import("./findings.mjs").Finding} Finding
 * @typedef {import("./findings.mjs").Baseline} Baseline
 * @typedef {import("./findings.mjs").Policy} Policy
 * @typedef {{
 *   tools: string[], mode: "check" | "update" | "prune", noBaseline: boolean, json: boolean, githubAnnotations: boolean,
 *   verbose: boolean, changed: string | null, max: number, reason: string | null, expires: string | null,
 *   help: boolean, listTools: boolean
 * }} Options
 * @typedef {{ description?: string, command: string[], cwd?: string, format: string, okExitCodes?: number[] }} ToolConfig
 * @typedef {{ baseline?: string, defaultTools: string[], tools: Record<string, ToolConfig>, policy?: Policy }} Config
 */

export const EXIT = { pass: 0, findings: 1, usage: 2, toolFailure: 3 }
const VALUE_FLAGS = ["--tools", "--changed", "--max", "--reason", "--expires"]
const BOOLEAN_FLAGS = ["--update-baseline", "--prune", "--no-baseline", "--json", "--github-annotations", "--verbose", "--help", "--list-tools"]

/**
 * @param {string[]} argv
 * @param {{ known: string[], defaults: string[] }} tools
 * @returns {{ options: Options } | { error: string }}
 */
export function parseArgs(argv, { known, defaults }) {
  /** @type {Record<string, string>} */
  const values = {}
  const flags = new Set()
  for (const arg of argv) {
    const eq = arg.indexOf("=")
    const name = eq < 0 ? arg : arg.slice(0, eq)
    if (VALUE_FLAGS.includes(name) && eq >= 0) values[name] = arg.slice(eq + 1)
    else if (name === "--changed") values[name] = "HEAD"
    else if (BOOLEAN_FLAGS.includes(arg)) flags.add(arg)
    else return { error: `unknown argument "${arg}" (see --help)` }
  }
  const selected = values["--tools"] !== undefined ? values["--tools"].split(",").filter(Boolean) : defaults
  if (selected.length === 0) return { error: "--tools= needs at least one tool" }
  const unknown = selected.filter((t) => !known.includes(t))
  if (unknown.length > 0) return { error: `unknown tool "${unknown[0]}" (known: ${known.join(", ")})` }
  const mode = flags.has("--update-baseline") ? "update" : flags.has("--prune") ? "prune" : "check"
  if (flags.has("--update-baseline") && flags.has("--prune")) return { error: "use either --update-baseline or --prune" }
  if (mode !== "check" && (flags.has("--no-baseline") || values["--changed"])) return { error: `--${mode === "update" ? "update-baseline" : "prune"} needs a full run: drop --no-baseline/--changed` }
  if ((values["--reason"] || values["--expires"]) && mode !== "update") return { error: "--reason/--expires only apply to --update-baseline" }
  if (values["--expires"] && !/^\d{4}-\d{2}-\d{2}$/.test(values["--expires"])) return { error: "--expires must be a date like 2027-01-31" }
  const max = values["--max"] === undefined ? 30 : Number(values["--max"])
  if (!Number.isInteger(max) || max < 0) return { error: "--max must be a whole number" }
  return {
    options: {
      tools: selected,
      mode,
      noBaseline: flags.has("--no-baseline"),
      json: flags.has("--json"),
      githubAnnotations: flags.has("--github-annotations"),
      verbose: flags.has("--verbose"),
      changed: values["--changed"] ?? null,
      max,
      reason: values["--reason"] ?? null,
      expires: values["--expires"] ?? null,
      help: flags.has("--help"),
      listTools: flags.has("--list-tools"),
    },
  }
}

/**
 * Validate quality/config.json; returns a list of problems (empty when valid).
 * @param {any} config
 * @param {string[]} formats known adapter formats
 */
export function validateConfig(config, formats) {
  const problems = []
  if (!config || typeof config.tools !== "object") return ["config needs a \"tools\" object"]
  for (const [name, tool] of Object.entries(/** @type {Record<string, any>} */ (config.tools))) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) problems.push(`tool "${name}": use lowercase letters, digits and dashes`)
    if (!Array.isArray(tool?.command) || tool.command.length === 0 || tool.command.some((/** @type {unknown} */ a) => typeof a !== "string")) problems.push(`tool "${name}": "command" must be a non-empty array of strings`)
    if (!formats.includes(tool?.format)) problems.push(`tool "${name}": unknown format "${tool?.format}" (known: ${formats.join(", ")})`)
  }
  for (const name of config.defaultTools ?? []) if (!config.tools[name]) problems.push(`defaultTools: unknown tool "${name}"`)
  return problems
}

/**
 * Repository-relative POSIX path for a path a tool printed relative to its working directory (or absolute).
 * @param {string} path
 * @param {{ root: string, cwd: string }} dirs absolute repository root and the tool's working directory
 */
export function rebasePath(path, { root, cwd }) {
  const posix = (/** @type {string} */ p) => p.replace(/\\/g, "/").replace(/\/+$/, "")
  const p = posix(path)
  const r = posix(root)
  const isAbsolute = /^[A-Za-z]:\//.test(p) || p.startsWith("/")
  const caseInsensitive = /^[A-Za-z]:\//.test(r)
  const full = isAbsolute ? p : `${posix(cwd)}/${p.replace(/^\.\//, "")}`
  const norm = (/** @type {string} */ s) => (caseInsensitive ? s.toLowerCase() : s)
  if (norm(full).startsWith(norm(r) + "/")) return full.slice(r.length + 1)
  return full
}

/**
 * Entries of the tools that ran can be compared and rewritten; all others are kept as they are.
 * @param {Baseline} baseline
 * @param {Set<string>} tools
 */
export function scopeBaseline(baseline, tools) {
  return {
    relevant: { version: /** @type {1} */ (1), findings: baseline.findings.filter((e) => tools.has(e.tool)) },
    untouched: baseline.findings.filter((e) => !tools.has(e.tool)),
  }
}

/**
 * @param {{ findings: Finding[], failures: string[], baseline: Baseline, policy: Policy, today: string, options: Options, changedFiles?: Set<string> | null }} input
 */
export function decide({ findings, failures, baseline, policy, today, options, changedFiles = null }) {
  const { relevant, untouched } = scopeBaseline(baseline, new Set(options.tools))
  const compareWith = options.noBaseline ? { version: /** @type {1} */ (1), findings: [] } : relevant
  const full = applyBaseline(findings, compareWith, { policy, today })
  const inScope = (/** @type {Finding} */ f) => !changedFiles || changedFiles.has(f.path)
  const result = changedFiles
    ? { ...full, new: { block: full.new.block.filter(inScope), review: full.new.review.filter(inScope), report: full.new.report.filter(inScope) }, resolved: [] }
    : full
  if (options.mode !== "check") {
    if (failures.length > 0) return { exitCode: EXIT.toolFailure, result, write: null, message: "baseline not written: a tool failed, so its findings are incomplete" }
    const next =
      options.mode === "prune"
        ? pruneBaseline(relevant, result.resolved)
        : buildBaseline(findings, relevant, { reason: options.reason ?? undefined, expires: options.expires ?? undefined, today })
    return { exitCode: EXIT.pass, result, write: { version: /** @type {1} */ (1), findings: [...untouched, ...next.findings] }, message: null }
  }
  const exitCode = failures.length > 0 ? EXIT.toolFailure : result.new.block.length > 0 ? EXIT.findings : EXIT.pass
  return { exitCode, result, write: null, message: null }
}

/**
 * One finding per line, keys in a fixed order, entries sorted (ordinal, not locale): reviewable diffs and fewer merge conflicts.
 * @param {Baseline} baseline
 */
export function serializeBaseline(baseline) {
  const sorted = baseline.findings
    .map((e) => /** @type {const} */ ([findingKey(e), e]))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, e]) => e)
  const lines = sorted.map((e) => {
    /** @type {Record<string, unknown>} */
    const ordered = { tool: e.tool, rule: e.rule, path: e.path, message: e.message, count: e.count }
    if (e.reason) ordered.reason = e.reason
    if (e.expires) ordered.expires = e.expires
    return `    ${JSON.stringify(ordered)}`
  })
  return `{\n  "version": 1,\n  "findings": [\n${lines.join(",\n")}${lines.length ? "\n" : ""}  ]\n}\n`
}

/** @param {Finding[]} findings */
function countByRule(findings) {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const f of findings) counts[`${f.tool}:${f.rule}`] = (counts[`${f.tool}:${f.rule}`] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]))
}

/**
 * The single next step for the reader, most urgent first.
 * @param {ReturnType<typeof decide>} d
 * @param {string[]} failures
 * @param {Options} options
 * @param {string} cli how to invoke this runner, for copy-paste hints
 */
export function nextStep(d, failures, options, cli) {
  const tools = `--tools=${options.tools.join(",")}`
  if (failures.length > 0) return "fix the TOOL FAILURE first (install the tool, fix its config); until then the findings are incomplete"
  if (options.mode !== "check") return "review the baseline diff (git diff quality/baseline.json) before committing it"
  if (d.result.new.block.length > 0)
    return `fix the BLOCK findings and rerun. Only if one is intended, accept it with: ${cli} ${tools} --update-baseline --reason="<why>" [--expires=YYYY-MM-DD]`
  if (d.result.expired.length > 0) return "EXPIRED entries are counted again: fix them, or re-accept with a new --reason/--expires"
  if (d.result.new.review.length > 0) return "look at the REVIEW findings; they do not fail the run"
  if (d.result.resolved.length > 0) return `${d.result.resolved.length} baseline entries no longer occur: ${cli} ${tools} --prune`
  return "none"
}

/**
 * @param {ReturnType<typeof decide>} d
 * @param {string[]} failures
 */
function status(d, failures) {
  if (failures.length > 0) return "TOOL FAILURE"
  return d.exitCode === EXIT.pass ? "PASS" : "FAIL"
}

/**
 * Compact text for terminals and agents: status first, one finding per line (path:line first), capped, then one next step.
 * @param {ReturnType<typeof decide>} d
 * @param {string[]} failures
 * @param {Options} options
 * @param {string} cli
 */
export function formatText(d, failures, options, cli) {
  const r = d.result
  const scope = options.changed ? ` (changed files since ${options.changed})` : ""
  const lines = [
    `quality: ${status(d, failures)} ${r.new.block.length} blocking, ${r.new.review.length} to review, ${r.new.report.length} report-only, ` +
      `${r.accepted.length} accepted [${options.tools.join(", ")}]${scope}`,
  ]
  for (const f of failures) lines.push(`TOOL FAILURE  ${f}`)
  const listed = [...r.new.block.map((f) => /** @type {const} */ (["BLOCK ", f])), ...r.new.review.map((f) => /** @type {const} */ (["REVIEW", f]))]
  for (const [label, f] of listed.slice(0, options.max)) lines.push(`${label}  ${f.path}${f.line ? `:${f.line}` : ""}  ${f.tool}:${f.rule}  ${f.message}`)
  if (listed.length > options.max) lines.push(`... ${listed.length - options.max} more (--max=${listed.length} or --json)`)
  for (const e of r.expired) lines.push(`EXPIRED  ${e.path}  ${e.tool}:${e.rule}  ${e.count}x since ${e.expires}${e.reason ? `: ${e.reason}` : ""}`)
  if (r.new.report.length > 0) lines.push(`report-only: ${Object.entries(countByRule(r.new.report)).map(([k, n]) => `${k} ${n}`).join(", ")}`)
  if (options.verbose && r.accepted.length > 0) lines.push(`accepted: ${Object.entries(countByRule(r.accepted)).map(([k, n]) => `${k} ${n}`).join(", ")}`)
  if (d.message) lines.push(`quality: ${d.message}`)
  lines.push(`next: ${nextStep(d, failures, options, cli)}`)
  return lines.join("\n")
}

/**
 * Stable machine-readable report (schema "quality-report/1").
 * @param {ReturnType<typeof decide>} d
 * @param {string[]} failures
 * @param {Options} options
 * @param {{ cli: string, durationsMs?: Record<string, number> }} extra
 */
export function toJson(d, failures, options, { cli, durationsMs = {} }) {
  const r = d.result
  return {
    schema: "quality-report/1",
    status: status(d, failures).toLowerCase().replace(" ", "-"),
    exitCode: d.exitCode,
    tools: options.tools,
    changedSince: options.changed,
    counts: {
      failures: failures.length,
      block: r.new.block.length,
      review: r.new.review.length,
      report: r.new.report.length,
      accepted: r.accepted.length,
      expired: r.expired.length,
      resolved: r.resolved.length,
    },
    failures,
    block: r.new.block,
    review: r.new.review,
    reportByRule: countByRule(r.new.report),
    expired: r.expired,
    resolved: r.resolved,
    durationsMs,
    next: nextStep(d, failures, options, cli),
  }
}

/** @param {string} s */
const escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
/** @param {string} s */
const escapeProperty = (s) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C")

/**
 * GitHub Actions workflow commands, so new findings show on the pull request diff.
 * @param {ReturnType<typeof decide>} d
 * @param {string[]} failures
 */
export function githubAnnotations(d, failures) {
  /** @param {"error" | "warning"} level @param {Finding} f */
  const line = (level, f) =>
    `::${level} file=${escapeProperty(f.path)}${f.line ? `,line=${f.line}` : ""},title=${escapeProperty(`${f.tool}:${f.rule}`)}::${escapeData(f.message)}`
  return [
    ...failures.map((f) => `::error title=quality tool failure::${escapeData(f)}`),
    ...d.result.new.block.map((f) => line("error", f)),
    ...d.result.new.review.map((f) => line("warning", f)),
  ]
}

/**
 * @param {Config} config
 * @param {string} cli
 */
export function helpText(config, cli) {
  return `Runs code-quality tools and fails only on findings that are not in the baseline.

Usage: ${cli} [--tools=a,b] [options]

Check (default):
  --tools=a,b          tools to run (default: ${config.defaultTools.join(",")}; list with --list-tools)
  --changed[=REF]      only report findings in files changed since REF (default HEAD, includes uncommitted/untracked)
  --no-baseline        count every finding, ignoring the baseline
  --max=N              list at most N findings in text output (default 30)
  --json               machine-readable report (schema quality-report/1)
  --github-annotations also print GitHub Actions annotations
  --verbose            also count accepted findings by rule

Baseline (full runs only; commit the resulting diff):
  --update-baseline    accept all current findings of the selected tools
    --reason="why"     reason stored on newly accepted entries
    --expires=DATE     YYYY-MM-DD after which they count again
  --prune              drop entries that no longer occur; never accepts new findings

Outcomes: BLOCK fails the run, REVIEW is shown only, report-only is counted only (see policy in quality/config.json).
Exit codes: 0 pass, 1 new blocking findings, 2 usage or config error, 3 a tool failed (findings incomplete).`
}

/** @param {Config} config */
export function listTools(config) {
  return Object.entries(config.tools)
    .map(([name, t]) => `${name}${config.defaultTools.includes(name) ? " (default)" : ""}  [${t.format}]  ${t.description ?? ""}`.trimEnd())
    .join("\n")
}
