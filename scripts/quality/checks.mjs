// @ts-check
// Check levels without I/O: which steps to run for a level, and when to advise the full level. See scripts/quality/README.md.

/**
 * @typedef {{ under: string, style: "rust-module" | "path" }} ChangedArgs
 * @typedef {{ name: string, levels: string[], command: string[], when?: string[], changedArgs?: ChangedArgs, lane?: string, description?: string, requires?: string[], okExitCodes?: number[], report?: boolean, platforms?: string[] }} Step
 * @typedef {{ path: string, why: string }} FullTrigger
 * @typedef {{ commits?: number, files?: number, lines?: number, days?: number }} WorkLimits
 * @typedef {{ advise?: WorkLimits, skipBelow?: WorkLimits, why?: string }} LevelSchedule
 * @typedef {{ levels: string[], steps: Step[], fullLevel?: string, fullWhen?: FullTrigger[], fullSince?: string, cargoJobs?: "auto" | number, schedule?: Record<string, LevelSchedule> }} Checks
 * @typedef {{ commits: number, files: number, lines: number, days: number }} WorkDone
 * @typedef {{ level: string, since: string, reasons: string[] }} LevelAdvice
 * @typedef {{ level: string, plan: boolean, keepGoing: boolean, since: string | null, help: boolean, verifyFull: boolean, force: boolean, all: boolean }} CheckOptions
 * @typedef {{ step: Step, run: boolean, why: string, args: string[] }} PlannedStep
 * @typedef {{ name: string, status: "ok" | "fail" | "skip" | "not-run", minutes?: number, detail?: string }} StepResult
 */

export const CHECK_EXIT = { pass: 0, failed: 1, usage: 2 }

/** Values of Node's `process.platform` that a step's "platforms" list may name. */
const PLATFORMS = ["win32", "linux", "darwin"]

/**
 * @param {string[]} argv
 * @param {Checks} checks
 * @returns {{ options: CheckOptions } | { error: string }}
 */
export function parseCheckArgs(argv, checks) {
  /** @type {CheckOptions} */
  const options = { level: checks.levels[0], plan: false, keepGoing: false, since: null, help: false, verifyFull: false, force: false, all: false }
  for (const arg of argv) {
    const [name, value] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null]
    if (name === "--level" && value) options.level = value
    else if (name === "--since" && value) options.since = value
    else if (arg === "--plan") options.plan = true
    else if (arg === "--keep-going") options.keepGoing = true
    else if (arg === "--verify-full") options.verifyFull = true
    else if (arg === "--force") options.force = true
    else if (arg === "--all") options.all = true
    else if (arg === "--help") options.help = true
    else return { error: `unknown argument "${arg}" (see --help)` }
  }
  if (!checks.levels.includes(options.level)) return { error: `unknown level "${options.level}" (known: ${checks.levels.join(", ")})` }
  return { options }
}

/**
 * Gate for deploy and release scripts: did the full level pass on this commit, with nothing uncommitted?
 * Commits after the pass that only changed the report (codeChangedSinceFull === false) still count.
 * @param {{ lastFull: string | null, head: string | null, dirty: boolean, codeChangedSinceFull?: boolean | null }} state
 * @returns {{ ok: boolean, message: string }}
 */
export function verifyFullPass({ lastFull, head, dirty, codeChangedSinceFull = null }) {
  if (!head) return { ok: false, message: "not a git repository with commits" }
  if (!lastFull) return { ok: false, message: "the full level never passed here; run it first" }
  if (lastFull !== head && codeChangedSinceFull !== false) return { ok: false, message: `the full level last passed on ${lastFull.slice(0, 8)}, not on HEAD ${head.slice(0, 8)}; run it again` }
  if (dirty) return { ok: false, message: `the full level passed on ${lastFull.slice(0, 8)}, but there are uncommitted changes since` }
  return { ok: true, message: lastFull === head ? `the full level passed on HEAD ${head.slice(0, 8)}` : `the full level passed on ${lastFull.slice(0, 8)}; only the report changed since` }
}

/**
 * @param {any} checks
 * @returns {string[]} problems (empty when valid)
 */
export function validateChecks(checks) {
  if (!checks || !Array.isArray(checks.levels) || checks.levels.length === 0) return ["checks needs a non-empty \"levels\" array"]
  if (!Array.isArray(checks.steps)) return ["checks needs a \"steps\" array"]
  const problems = []
  const names = new Set()
  for (const step of checks.steps) {
    const label = `step "${step?.name}"`
    if (typeof step?.name !== "string" || names.has(step.name)) problems.push(`${label}: needs a unique name`)
    names.add(step?.name)
    if (!Array.isArray(step?.command) || step.command.length === 0 || step.command.some((/** @type {unknown} */ a) => typeof a !== "string")) problems.push(`${label}: "command" must be a non-empty array of strings`)
    for (const level of step?.levels ?? []) if (!checks.levels.includes(level)) problems.push(`${label}: unknown level "${level}"`)
    if (!Array.isArray(step?.levels) || step.levels.length === 0) problems.push(`${label}: needs "levels"`)
    const ca = step?.changedArgs
    if (ca && (typeof ca.under !== "string" || !["rust-module", "path"].includes(ca.style))) problems.push(`${label}: "changedArgs" needs "under" and a style (rust-module, path)`)
    if (step?.lane !== undefined && (typeof step.lane !== "string" || !step.lane)) problems.push(`${label}: "lane" must be a name`)
    if (step?.requires !== undefined && (!Array.isArray(step.requires) || step.requires.some((/** @type {unknown} */ r) => typeof r !== "string"))) problems.push(`${label}: "requires" must be a list of program names`)
    if (step?.okExitCodes !== undefined && (!Array.isArray(step.okExitCodes) || step.okExitCodes.some((/** @type {unknown} */ c) => !Number.isInteger(c)))) problems.push(`${label}: "okExitCodes" must be a list of whole numbers`)
    if (step?.report !== undefined && typeof step.report !== "boolean") problems.push(`${label}: "report" must be true or false`)
    if (step?.platforms !== undefined && (!Array.isArray(step.platforms) || step.platforms.length === 0 || step.platforms.some((/** @type {unknown} */ p) => !PLATFORMS.includes(/** @type {string} */ (p))))) problems.push(`${label}: "platforms" must be a list of ${PLATFORMS.join(", ")}`)
  }
  const jobs = checks.cargoJobs
  if (jobs !== undefined && jobs !== "auto" && !(Number.isInteger(jobs) && jobs > 0)) problems.push('cargoJobs: use "auto" or a whole number above 0')
  for (const [level, schedule] of Object.entries(checks.schedule ?? {})) {
    if (!checks.levels.includes(level)) problems.push(`schedule: unknown level "${level}"`)
    for (const key of ["advise", "skipBelow"]) {
      const limits = schedule?.[key]
      if (limits === undefined) continue
      const bad = Object.entries(limits).filter(([k, v]) => !["commits", "files", "lines", "days"].includes(k) || !(Number.isInteger(v) && v > 0))
      if (bad.length > 0 || Object.keys(limits).length === 0) problems.push(`schedule.${level}.${key}: use whole numbers above 0 for commits, files, lines or days`)
    }
  }
  if (checks.fullLevel && !checks.levels.includes(checks.fullLevel)) problems.push(`fullLevel: unknown level "${checks.fullLevel}"`)
  return problems
}

/**
 * A path matches a prefix ending in "/" (a folder) or an exact file path.
 * @param {string} path repository-relative POSIX path
 * @param {string[]} patterns
 */
export function matchesAny(path, patterns) {
  return patterns.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p))
}

/**
 * Steps grouped by lane, in config order. Lanes run side by side; steps inside a lane run one after another.
 * @param {PlannedStep[]} planned
 * @returns {{ lane: string, indexes: number[] }[]}
 */
export function laneGroups(planned) {
  /** @type {Map<string, number[]>} */
  const lanes = new Map()
  planned.forEach((p, i) => {
    const lane = p.step.lane ?? "main"
    lanes.set(lane, [...(lanes.get(lane) ?? []), i])
  })
  return [...lanes.entries()].map(([lane, indexes]) => ({ lane, indexes }))
}

/**
 * Number of parallel compile jobs for cargo. "auto" leaves a quarter of the cores free, so the machine stays usable.
 * @param {"auto" | number | undefined} setting
 * @param {number} cpuCount
 * @returns {number | null} null: leave cargo's own default
 */
export function cargoJobs(setting, cpuCount) {
  if (setting === undefined) return null
  if (setting === "auto") return Math.max(1, Math.floor(cpuCount * 0.75))
  return setting
}

/**
 * Extra arguments naming what changed under `spec.under`: file paths, or Rust module paths usable as `cargo test` filters.
 * Returns null when everything must run (a crate root changed, or nothing is known).
 * @param {ChangedArgs} spec
 * @param {Set<string> | null} changed
 * @returns {string[] | null}
 */
export function changedArgs(spec, changed) {
  if (changed === null) return null
  const files = [...changed].filter((f) => f.startsWith(spec.under)).sort()
  if (spec.style === "path") return files
  const modules = new Set()
  for (const file of files) {
    if (!file.endsWith(".rs")) continue
    const rel = file.slice(spec.under.length, -".rs".length)
    // The crate root declares every module, so its tests (and macros) can touch anything.
    if (rel === "lib" || rel === "main") return null
    modules.add(rel.replace(/\/mod$/, "").split("/").join("::"))
  }
  return [...modules]
}

/**
 * Steps of a level in config order. A step with "when" runs only if a changed file matches; on the full level, always.
 * @param {Checks} checks
 * @param {string} level
 * @param {Set<string> | null} changed files changed since the base (null: unknown, run everything)
 * @param {(program: string) => boolean} [installed] whether a program in a step's "requires" can be started
 * @param {string | null} [platform] the current `process.platform`; null runs steps for every platform
 * @returns {PlannedStep[]}
 */
export function planSteps(checks, level, changed, installed = () => true, platform = null) {
  const full = level === checks.fullLevel
  return checks.steps
    .filter((step) => step.levels.includes(level))
    .map((step) => {
      if (platform && step.platforms && !step.platforms.includes(platform)) return { step, run: false, why: `only on ${step.platforms.join(", ")}`, args: [] }
      const missing = (step.requires ?? []).filter((program) => !installed(program))
      if (missing.length > 0) return { step, run: false, why: `${missing.join(", ")} not installed`, args: [] }
      const args = step.changedArgs && !full ? (changedArgs(step.changedArgs, changed) ?? []) : []
      const scope = args.length ? ` (${args.length > 3 ? `${args.slice(0, 3).join(", ")} +${args.length - 3}` : args.join(", ")})` : ""
      if (!step.when || full || changed === null) return { step, run: true, why: `always${scope}`, args }
      const hit = [...changed].find((f) => matchesAny(f, step.when ?? []))
      return hit ? { step, run: true, why: `${hit} changed${scope}`, args } : { step, run: false, why: `no changes in ${step.when.join(", ")}`, args }
    })
}

/**
 * Files that call for the full level, with the configured reason.
 * @param {Checks} checks
 * @param {Set<string>} changedSinceFull files changed since the last full pass
 * @returns {FullTrigger[]}
 */
export function fullAdvice(checks, changedSinceFull) {
  const advice = []
  for (const trigger of checks.fullWhen ?? []) {
    const hit = [...changedSinceFull].find((f) => matchesAny(f, [trigger.path]))
    if (hit) advice.push({ path: hit, why: trigger.why })
  }
  return advice
}

const WORK_WORDS = /** @type {const} */ ({ commits: "commits", files: "code files changed", lines: "lines changed", days: "days" })

/**
 * Limits the work since the last pass reached or crossed, in words. Empty: no limit reached.
 * @param {WorkDone} work
 * @param {WorkLimits | undefined} limits
 */
export function limitsReached(work, limits) {
  return Object.entries(limits ?? {})
    .filter(([key, limit]) => work[/** @type {keyof WorkDone} */ (key)] >= limit)
    .map(([key, limit]) => `${work[/** @type {keyof WorkDone} */ (key)]} ${WORK_WORDS[/** @type {keyof WorkDone} */ (key)]} (advice from ${limit})`)
}

/**
 * Heavier levels worth running because much work piled up since their last pass. Only levels after
 * `level` in the list can be advised; a level that never passed is advised once there is any code change.
 * @param {Checks} checks
 * @param {string} level the level that just ran
 * @param {Record<string, { since: string, work: WorkDone | null }>} workByLevel work since each scheduled level last passed
 * @returns {LevelAdvice[]}
 */
export function scheduleAdvice(checks, level, workByLevel) {
  const after = checks.levels.slice(checks.levels.indexOf(level) + 1)
  /** @type {LevelAdvice[]} */
  const advice = []
  for (const heavier of after) {
    const schedule = checks.schedule?.[heavier]
    const state = workByLevel[heavier]
    if (!schedule?.advise || !state) continue
    if (state.work === null) {
      advice.push({ level: heavier, since: state.since, reasons: ["it never passed here"] })
      continue
    }
    const reasons = limitsReached(state.work, schedule.advise)
    if (reasons.length > 0) advice.push({ level: heavier, since: state.since, reasons })
  }
  return advice
}

/**
 * Whether a heavy level can be skipped because hardly anything changed since it last passed. It is skipped
 * only when the work stays below every `skipBelow` limit; `--force` always runs it.
 * @param {Checks} checks
 * @param {string} level
 * @param {{ since: string, work: WorkDone | null }} state
 * @param {boolean} force
 * @returns {{ skip: false } | { skip: true, message: string }}
 */
export function skipDecision(checks, level, state, force) {
  const limits = checks.schedule?.[level]?.skipBelow
  if (force || !limits || state.work === null) return { skip: false }
  if (limitsReached(state.work, limits).length > 0) return { skip: false }
  const w = state.work
  const what = `${w.commits} commits, ${w.files} code files and ${w.lines} lines changed in ${w.days} days`
  const below = Object.entries(limits).map(([k, v]) => `${v} ${WORK_WORDS[/** @type {keyof WorkDone} */ (k)]}`).join(", ")
  return { skip: true, message: `${level} last passed on ${state.since}; since then only ${what}. That is below every limit (${below}), so this run would mostly repeat the last one` }
}

/**
 * @param {{ level: string, results: StepResult[], advice: FullTrigger[], base: string, checks: Checks, cli: string, plan: boolean, wallMinutes?: number, levelAdvice?: LevelAdvice[] }} input
 */
export function formatCheckReport({ level, results, advice, base, checks, cli, plan, wallMinutes, levelAdvice = [] }) {
  const ran = results.filter((r) => r.status === "ok" || r.status === "fail")
  const failed = results.filter((r) => r.status === "fail")
  const skipped = results.filter((r) => r.status === "skip")
  const minutes = wallMinutes ?? ran.reduce((sum, r) => sum + (r.minutes ?? 0), 0)
  const state = plan ? "PLAN" : failed.length > 0 ? "FAIL" : "PASS"
  const lines = [`check ${level}: ${state} ${plan ? results.length - skipped.length : ran.length} steps, ${skipped.length} skipped${plan ? "" : `, ${minutes.toFixed(1)} min`} (changes since ${base})`]
  for (const r of results) {
    const label = { ok: "ok   ", fail: "FAIL ", skip: "skip ", "not-run": "-    " }[r.status]
    lines.push(`  ${plan && r.status === "not-run" ? "run  " : label} ${r.name}${r.minutes !== undefined ? ` ${r.minutes.toFixed(1)} min` : ""}${r.detail ? `  ${r.detail}` : ""}`)
  }
  const full = checks.fullLevel
  const adviseFull = full && level !== full && advice.length > 0
  if (adviseFull) for (const a of advice) lines.push(`full advised: ${a.path} changed (${a.why})`)
  for (const a of levelAdvice) {
    const why = checks.schedule?.[a.level]?.why
    lines.push(`${a.level} advised: since its last pass (${a.since}): ${a.reasons.join(", ")}${why ? `. ${why}` : ""}`)
  }
  const firstLevelAdvice = levelAdvice[0]
  let next = "none"
  if (failed.length > 0) next = `fix ${failed[0].name} (log above), then rerun: ${cli} --level=${level}`
  else if (adviseFull) next = `run the full level before pushing or deploying: ${cli} --level=${full}`
  else if (firstLevelAdvice) next = `when there is time, run: ${cli} --level=${firstLevelAdvice.level}`
  else if (plan) next = `${cli} --level=${level}`
  lines.push(`next: ${next}`)
  return lines.join("\n")
}

/**
 * @param {Checks} checks
 * @param {string} cli
 */
export function checkHelpText(checks, cli) {
  const levels = checks.levels
    .map((level) => `  ${level.padEnd(10)} ${checks.steps.filter((s) => s.levels.includes(level)).map((s) => s.name + (s.when && level !== checks.fullLevel ? "*" : "")).join(", ")}`)
    .join("\n")
  return `Runs the check steps of a level from quality/config.json ("checks"), stopping at the first failure.

Usage: ${cli} [--level=${checks.levels.join("|")}] [--plan] [--keep-going] [--since=REF] [--force] [--all]

Levels (* = only when files under its "when" paths changed):
${levels}

  --plan        show which steps would run and why, run nothing
  --keep-going  run the remaining steps after a failure
  --since=REF   base for changed files (default: last full pass, else ${checks.fullSince ?? "HEAD"})
  --verify-full exit 0 only if the full level passed on this exact commit with no uncommitted changes
                (a gate for deploy and release scripts); runs nothing
  --force       run a heavy level even when hardly anything changed since it last passed
  --all         run every step of the level, whatever changed (CI uses this: a fresh checkout has no history)

Each step's output goes to a log file; a failure prints its last lines. The full level advice compares
against the last passing full run. A lighter level also advises a heavier one when much work piled up
since that one last passed ("schedule" in the settings), and a heavy level is skipped when almost
nothing changed. Exit codes: 0 pass or skipped, 1 a step failed, 2 usage or config error.`
}
