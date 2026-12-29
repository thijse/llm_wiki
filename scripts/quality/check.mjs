#!/usr/bin/env node
// @ts-check
// Check-level CLI: runs the steps of a level from quality/config.json ("checks"). See scripts/quality/README.md.
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CHECK_EXIT, cargoJobs, checkHelpText, formatCheckReport, fullAdvice, laneGroups, parseCheckArgs, planSteps, scheduleAdvice, skipDecision, validateChecks, verifyFullPass } from "./checks.mjs"
import { recordRun } from "./report.mjs"

/** @typedef {import("./checks.mjs").StepResult} StepResult */

const CLI = "node scripts/quality/check.mjs"
const root = resolve(fileURLToPath(import.meta.url), "..", "..", "..")

/** @param {string} message */
function usageError(message) {
  console.error(`check: ${message}`)
  process.exit(CHECK_EXIT.usage)
}

/** @param {string[]} args */
function git(args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  return res.status === 0 ? res.stdout.trim() : null
}

const configPath = join(root, "quality", "config.json")
if (!existsSync(configPath)) usageError("missing quality/config.json")
/** @type {import("./checks.mjs").Checks} */
const checks = JSON.parse(readFileSync(configPath, "utf8")).checks
const problems = validateChecks(checks)
if (problems.length > 0) usageError(`invalid "checks" in quality/config.json:\n  ${problems.join("\n  ")}`)

const parsed = parseCheckArgs(process.argv.slice(2), checks)
if ("error" in parsed) usageError(parsed.error)
const { options } = /** @type {{ options: import("./checks.mjs").CheckOptions }} */ (parsed)
if (options.help) {
  console.log(checkHelpText(checks, CLI))
  process.exit(CHECK_EXIT.pass)
}

// Inside .git: local state, never committed.
const gitDir = git(["rev-parse", "--absolute-git-dir"])
const markerPath = gitDir ? join(gitDir, "quality-last-full") : null
const lastFull = markerPath && existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : null
// The report is rewritten by every run, so it never counts as a code change.
const notReport = ["--", ".", ":(exclude)quality/report.html"]
const isDirty = () => git(["status", "--porcelain", "--untracked-files=no", ...notReport]) !== ""
if (options.verifyFull) {
  const head = git(["rev-parse", "HEAD"])
  const changedSinceFull = lastFull && head ? git(["diff", "--name-only", lastFull, head, ...notReport]) : null
  const gate = verifyFullPass({ lastFull, head, dirty: isDirty(), codeChangedSinceFull: changedSinceFull === null ? null : changedSinceFull !== "" })
  console.log(`check: ${gate.ok ? "PASS" : "FAIL"} ${gate.message}`)
  process.exit(gate.ok ? CHECK_EXIT.pass : CHECK_EXIT.failed)
}
const base =
  options.since ??
  (lastFull && git(["cat-file", "-e", `${lastFull}^{commit}`]) !== null ? lastFull : null) ??
  (checks.fullSince ? git(["merge-base", "HEAD", checks.fullSince]) : null) ??
  "HEAD"
const diff = git(["diff", "--name-only", base])
const untracked = git(["ls-files", "--others", "--exclude-standard"])
if (diff === null) usageError(`git diff against ${base} failed`)
const changed = new Set(`${diff}\n${untracked ?? ""}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
const baseLabel = base === lastFull ? `last full pass ${base.slice(0, 8)}` : base.length === 40 ? base.slice(0, 8) : base

/** Marker file with the commit on which a level last passed (the full level keeps its older name). */
const passMarker = (/** @type {string} */ level) => (gitDir ? join(gitDir, level === checks.fullLevel ? "quality-last-full" : `quality-last-${level}`) : null)

/**
 * Work since a commit: commits, changed code files and lines (tests, lockfiles, docs and the report left out), and days.
 * @param {string | null} since
 * @returns {import("./checks.mjs").WorkDone | null}
 */
function workSince(since) {
  if (!since || git(["cat-file", "-e", `${since}^{commit}`]) === null) return null
  const code = ["--", "src", "src-tauri/src", "mcp-server/src", "scripts", ":(exclude)*.test.ts", ":(exclude)*.test.tsx"]
  const commits = Number(git(["rev-list", "--count", `${since}..HEAD`]) ?? "0")
  const numstat = git(["diff", "--numstat", since, ...code]) ?? ""
  let files = 0
  let lines = 0
  for (const row of numstat.split(/\r?\n/).filter(Boolean)) {
    const [added, removed] = row.split("\t")
    files += 1
    lines += (Number(added) || 0) + (Number(removed) || 0)
  }
  const then = Number(git(["log", "-1", "--format=%ct", since]) ?? "0")
  const days = then ? Math.floor((Date.now() / 1000 - then) / 86400) : 0
  return { commits, files, lines, days }
}

/** @param {string} level */
function levelState(level) {
  const marker = passMarker(level)
  const sha = marker && existsSync(marker) ? readFileSync(marker, "utf8").trim() : null
  return { since: sha ? sha.slice(0, 8) : "never", work: workSince(sha) }
}

if (!options.plan && !options.verifyFull) {
  const decision = skipDecision(checks, options.level, levelState(options.level), options.force || options.all)
  if (decision.skip) {
    console.log(`check ${options.level}: SKIPPED ${decision.message}.`)
    console.log(`next: this level was not run. To run it anyway: ${CLI} --level=${options.level} --force`)
    process.exit(CHECK_EXIT.pass)
  }
}

/** @param {string} program */
function installed(program) {
  const finder = process.platform === "win32" ? "where" : "which"
  return spawnSync(finder, [program], { stdio: "ignore" }).status === 0
}

const planned = planSteps(checks, options.level, options.all ? null : changed, installed, process.platform)
const advice = fullAdvice(checks, changed)
/** @type {Record<string, { since: string, work: import("./checks.mjs").WorkDone | null }>} */
const workByLevel = {}
for (const level of Object.keys(checks.schedule ?? {})) workByLevel[level] = levelState(level)
const levelAdvice = scheduleAdvice(checks, options.level, workByLevel)
const jobs = process.env.CARGO_BUILD_JOBS ? null : cargoJobs(checks.cargoJobs, availableParallelism())
const childEnv = jobs === null ? process.env : { ...process.env, CARGO_BUILD_JOBS: String(jobs) }

/**
 * @param {string[]} argv
 * @param {string} logPath
 * @returns {Promise<number>}
 */
function runLogged(argv, logPath) {
  const [cmd, ...args] = argv
  const program = cmd === "node" ? process.execPath : cmd
  const windows = process.platform === "win32"
  const quote = (/** @type {string} */ a) => (windows && /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)
  return new Promise((done) => {
    const log = createWriteStream(logPath)
    const child = spawn(windows ? quote(program) : program, windows ? args.map(quote) : args, { cwd: root, shell: windows, env: childEnv })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    child.on("error", (err) => {
      log.end(`\ncould not start ${cmd}: ${err.message}\n`)
      done(-1)
    })
    child.on("close", (code) => log.end(() => done(code ?? -1)))
  })
}

/** @param {string} logPath */
function tail(logPath) {
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/).filter((l) => l.trim())
  return lines.slice(-8).map((l) => `      ${l.slice(0, 300)}`).join("\n")
}

/** In GitHub Actions, pass on the annotations a step printed into its log, so they show on the pull request. @param {string} logPath */
function forwardAnnotations(logPath) {
  if (process.env.GITHUB_ACTIONS !== "true") return
  for (const line of readFileSync(logPath, "utf8").split(/\r?\n/)) if (/^::(error|warning|notice)/.test(line)) console.log(line)
}

/** @type {StepResult[]} */
const results = new Array(planned.length)
let failed = false
const logDir = join(gitDir ?? join(root, ".git"), "quality-logs")
mkdirSync(logDir, { recursive: true })
const lanes = laneGroups(planned)
if (!options.plan && lanes.length > 1) console.log(`check: lanes running side by side: ${lanes.map((l) => l.lane).join(", ")}${jobs ? ` (cargo jobs: ${jobs})` : ""}`)
const levelStarted = Date.now()

/** @param {number[]} indexes */
async function runLane(indexes) {
  for (const i of indexes) {
    const p = planned[i]
    if (!p.run) {
      results[i] = { name: p.step.name, status: "skip", detail: p.why }
      continue
    }
    if (options.plan || (failed && !options.keepGoing)) {
      results[i] = { name: p.step.name, status: "not-run", detail: options.plan ? p.why : undefined }
      continue
    }
    const logPath = join(logDir, `${p.step.name}.log`)
    const command = [...p.step.command, ...p.args]
    console.log(`check: ${p.step.name}: ${command.join(" ")}`)
    const started = Date.now()
    const code = await runLogged(command, logPath)
    const minutes = (Date.now() - started) / 60000
    forwardAnnotations(logPath)
    if ((p.step.okExitCodes ?? [0]).includes(code)) {
      let detail
      if (p.step.report) {
        const reportDir = join(root, "quality", "reports")
        mkdirSync(reportDir, { recursive: true })
        const saved = join(reportDir, `${p.step.name}.txt`)
        copyFileSync(logPath, saved)
        detail = `report: ${saved}`
      }
      results[i] = { name: p.step.name, status: "ok", minutes, detail }
    }
    else {
      failed = true
      // The log file is gone when the CI machine stops, so print all of it there.
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::group::log of ${p.step.name}\n${readFileSync(logPath, "utf8")}\n::endgroup::`)
      results[i] = { name: p.step.name, status: "fail", minutes, detail: `exit ${code}, log ${logPath}\n${tail(logPath)}` }
    }
  }
}

await Promise.all(lanes.map((l) => runLane(l.indexes)))
const wallMinutes = (Date.now() - levelStarted) / 60000

const levelMarker = passMarker(options.level)
if (!options.plan && !failed && levelMarker && (options.level === checks.fullLevel || checks.schedule?.[options.level])) {
  const head = git(["rev-parse", "HEAD"])
  // Only a clean tree proves the commit passed.
  if (head && !isDirty()) writeFileSync(levelMarker, `${head}\n`)
}

console.log(formatCheckReport({ level: options.level, results, advice, base: baseLabel, checks, cli: CLI, plan: options.plan, wallMinutes: options.plan ? undefined : wallMinutes, levelAdvice }))
if (!options.plan) {
  const reportPath = recordRun({
    kind: "check",
    level: options.level,
    status: failed ? "fail" : "pass",
    steps: results.map((r) => ({ name: r.name, status: r.status, minutes: r.minutes })),
    advice: options.level === checks.fullLevel ? [] : advice,
  })
  if (reportPath) console.log(`report: ${reportPath}`)
}
process.exit(failed ? CHECK_EXIT.failed : CHECK_EXIT.pass)
