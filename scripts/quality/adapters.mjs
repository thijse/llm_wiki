// @ts-check
// Tool output -> shared finding format. Each adapter also reports tool failures, so "no output" never passes as clean.
// Paths are returned as the tool printed them (relative to its working directory, or absolute); the runner rebases them.

/** @typedef {import("./findings.mjs").Finding} Finding */
/** @typedef {(text: string, tool: string) => { findings: Finding[], failures: string[] }} Adapter */

/**
 * @param {string} text oxlint `-f json` output
 * @returns {{ findings: Finding[], failures: string[] }}
 */
export function fromOxlint(text) {
  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { findings: [], failures: [`oxlint: output is not JSON: ${text.slice(0, 200)}`] }
  }
  if (!Array.isArray(parsed?.diagnostics)) return { findings: [], failures: ["oxlint: no diagnostics array in output"] }
  /** @type {Finding[]} */
  const findings = []
  /** @type {string[]} */
  const failures = []
  for (const d of parsed.diagnostics) {
    const message = String(d.message ?? "")
    const rule = String(d.code || (message.startsWith("Unused eslint-disable") ? "unused-disable-directive" : "unknown"))
    // A broken tsconfig silently disables every type-aware rule.
    if (rule.includes("tsconfig-error")) {
      failures.push(`oxlint: ${d.message} ${d.help ?? ""} (${d.filename})`.trim())
      continue
    }
    findings.push({
      tool: "oxlint",
      rule,
      path: String(d.filename ?? ""),
      message,
      severity: d.severity === "error" ? "error" : "warning",
      line: d.labels?.[0]?.span?.line,
    })
  }
  return { findings, failures }
}

/**
 * @param {string} text `cargo ... --message-format=json` output (one JSON object per line)
 * @returns {{ findings: Finding[], failures: string[] }}
 */
export function fromCargo(text) {
  /** @type {Finding[]} */
  const findings = []
  /** @type {string[]} */
  const failures = []
  const seen = new Set()
  let finished = false
  let success = true
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue
    /** @type {any} */
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.reason === "build-finished") {
      finished = true
      success = Boolean(msg.success)
      continue
    }
    if (msg.reason !== "compiler-message") continue
    const m = msg.message
    if (m.level !== "warning" && m.level !== "error") continue
    const span = (m.spans ?? []).find((/** @type {any} */ s) => s.is_primary) ?? m.spans?.[0]
    const code = m.code?.code
    if (!code) {
      // Summaries ("N warnings emitted") have no span; a spanned error without a code is a compile error.
      if (m.level === "error" && span) failures.push(`cargo: ${span.file_name}:${span.line_start} ${m.message}`)
      continue
    }
    if (!span) continue
    // rustc's own error codes (E0308, E0514) mean the crate did not compile: a tool failure, not a lint finding.
    if (m.level === "error" && /^E\d{4}$/.test(code)) {
      failures.push(`cargo: ${span.file_name}:${span.line_start} ${code} ${m.message}`)
      continue
    }
    const path = String(span.file_name).replace(/\\/g, "/")
    // --all-targets reports lib warnings again for the test build.
    const dedupe = `${code}|${path}|${span.line_start}|${span.column_start}|${m.message}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    findings.push({ tool: "cargo", rule: code, path, message: m.message, severity: m.level, line: span.line_start })
  }
  if (!finished) failures.push("cargo: no build-finished message (did the command run?)")
  else if (!success && !findings.some((f) => f.severity === "error") && failures.length === 0) failures.push("cargo: build failed")
  return { findings, failures }
}

const SARIF_LEVEL = /** @type {Record<string, string>} */ ({ error: "error", warning: "warning", note: "warning", none: "warning" })

/**
 * SARIF 2.1.0, the common output format of linters in many languages (ruff, semgrep, golangci-lint, eslint formatters, fallow, korsai, ...).
 * @param {string} text
 * @param {string} tool finding.tool to record
 * @returns {{ findings: Finding[], failures: string[] }}
 */
export function fromSarif(text, tool) {
  /** @type {any} */
  let log
  try {
    log = JSON.parse(text)
  } catch {
    return { findings: [], failures: [`${tool}: output is not SARIF JSON: ${text.slice(0, 200)}`] }
  }
  if (!Array.isArray(log?.runs)) return { findings: [], failures: [`${tool}: SARIF log has no runs array`] }
  /** @type {Finding[]} */
  const findings = []
  for (const run of log.runs) {
    for (const r of run.results ?? []) {
      const loc = r.locations?.[0]?.physicalLocation
      const uri = String(loc?.artifactLocation?.uri ?? "")
      const path = uri.startsWith("file:") ? decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:)/, "$1") : decodeURIComponent(uri)
      findings.push({
        tool,
        rule: String(r.ruleId ?? r.rule?.id ?? "unknown"),
        path,
        message: String(r.message?.text ?? r.message?.markdown ?? ""),
        severity: SARIF_LEVEL[r.level ?? "warning"] ?? "warning",
        line: loc?.region?.startLine,
      })
    }
  }
  return { findings, failures: [] }
}

/**
 * Our own format, for custom checks: a JSON array of { rule, path, message, severity?, line? }.
 * @param {string} text
 * @param {string} tool finding.tool to record
 * @returns {{ findings: Finding[], failures: string[] }}
 */
export function fromFindingsJson(text, tool) {
  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { findings: [], failures: [`${tool}: output is not JSON: ${text.slice(0, 200)}`] }
  }
  if (!Array.isArray(parsed)) return { findings: [], failures: [`${tool}: expected a JSON array of findings`] }
  const bad = parsed.findIndex((f) => typeof f?.rule !== "string" || typeof f?.path !== "string" || typeof f?.message !== "string")
  if (bad >= 0) return { findings: [], failures: [`${tool}: finding ${bad} needs string rule, path and message`] }
  return {
    findings: parsed.map((f) => ({
      tool,
      rule: f.rule,
      path: f.path,
      message: f.message,
      severity: f.severity === "error" ? "error" : "warning",
      ...(typeof f.line === "number" ? { line: f.line } : {}),
    })),
    failures: [],
  }
}

/** Output formats a tool in quality/config.json can declare. */
/** @type {Record<string, Adapter>} */
export const ADAPTERS = {
  "oxlint-json": (text) => fromOxlint(text),
  "cargo-json": (text) => fromCargo(text),
  sarif: fromSarif,
  "findings-json": fromFindingsJson,
}
