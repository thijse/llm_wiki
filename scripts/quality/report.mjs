#!/usr/bin/env node
// @ts-check
// Writes quality/report.html from the baseline, its git history and the local run log. Also used by run.mjs and check.mjs.
// Usage: node scripts/quality/report.mjs [--out=FILE]   (CI writes CI-code-quality-report.html this way)
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { LIMITS, diffBaselines, renderReport, trimRunLog } from "./html-report.mjs"

/** @typedef {import("./html-report.mjs").RunRecord} RunRecord */

const root = resolve(fileURLToPath(import.meta.url), "..", "..", "..")
const BASELINE = "quality/baseline.json"
const REPORT = join(root, "quality", "report.html")

/** @param {string[]} args */
function git(args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  return res.status === 0 ? res.stdout : null
}

function stateDir() {
  const gitDir = git(["rev-parse", "--absolute-git-dir"])?.trim()
  const dir = join(gitDir ?? join(root, ".git"), "quality-logs")
  mkdirSync(dir, { recursive: true })
  return dir
}

/** @param {string | null} text */
function parseBaseline(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function baselineHistory() {
  /** @type {import("./html-report.mjs").HistoryItem[]} */
  const items = []
  const current = parseBaseline(existsSync(join(root, BASELINE)) ? readFileSync(join(root, BASELINE), "utf8") : null)
  const head = parseBaseline(git(["show", `HEAD:${BASELINE}`]))
  const pending = diffBaselines(head, current)
  if (pending.added.length + pending.removed.length > 0) items.push({ commit: "working", date: "uncommitted", subject: "(not committed yet)", diff: pending })
  const log = git(["log", `-n${LIMITS.history}`, "--format=%H%x09%ad%x09%s", "--date=short", "--", BASELINE]) ?? ""
  for (const line of log.split(/\r?\n/).filter(Boolean)) {
    const [commit, date, ...subject] = line.split("\t")
    const after = parseBaseline(git(["show", `${commit}:${BASELINE}`]))
    const before = parseBaseline(git(["show", `${commit}^:${BASELINE}`]))
    items.push({ commit, date, subject: subject.join("\t"), diff: diffBaselines(before, after) })
  }
  return items
}

/** Append one run to the local log (kept to the newest runs) and regenerate the report. */
export function recordRun(/** @type {Omit<import("./html-report.mjs").LintRun, "at" | "commit"> | Omit<import("./html-report.mjs").CheckRun, "at" | "commit">} */ run) {
  try {
    const log = join(stateDir(), "runs.jsonl")
    const record = { ...run, at: new Date().toISOString(), commit: git(["rev-parse", "HEAD"])?.trim() ?? "" }
    appendFileSync(log, `${JSON.stringify(record)}\n`)
    const lines = readFileSync(log, "utf8").split(/\r?\n/)
    if (lines.length > LIMITS.keptRuns * 1.5) writeFileSync(log, `${trimRunLog(lines).join("\n")}\n`)
    return writeReport()
  } catch (err) {
    // The report is a convenience: never fail a check because of it.
    console.error(`quality: report not updated: ${err instanceof Error ? err.message : err}`)
    return null
  }
}

/** Writes the report to `out` (default quality/report.html) and returns the path. @param {string} [out] */
export function writeReport(out = REPORT) {
  const log = join(stateDir(), "runs.jsonl")
  const runs = existsSync(log)
    ? trimRunLog(readFileSync(log, "utf8").split(/\r?\n/), LIMITS.runs * 5).flatMap((l) => {
        try {
          return [JSON.parse(l)]
        } catch {
          return []
        }
      })
    : []
  const html = renderReport({
    generatedAt: new Date().toISOString(),
    commit: git(["rev-parse", "HEAD"])?.trim() ?? "",
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ?? "",
    baseline: parseBaseline(existsSync(join(root, BASELINE)) ? readFileSync(join(root, BASELINE), "utf8") : null) ?? { version: 1, findings: [] },
    history: baselineHistory(),
    runs,
  })
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  return out
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const unknown = process.argv.slice(2).filter((a) => !a.startsWith("--out="))
  const out = process.argv.slice(2).find((a) => a.startsWith("--out="))?.slice("--out=".length)
  if (unknown.length > 0 || out === "") {
    console.error(`quality: unknown argument ${unknown[0] ?? "--out= (needs a file name)"}; usage: node scripts/quality/report.mjs [--out=FILE]`)
    process.exit(2)
  }
  console.log(`quality: report written to ${writeReport(out ? resolve(out) : undefined)}`)
}
