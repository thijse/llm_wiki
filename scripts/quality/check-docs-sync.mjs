#!/usr/bin/env node
// @ts-check
// Checks that code changes covered by quality/docs-map.json come with a doc change, or with a
// "Docs-checked: <rule> - <reason>" line in a commit message. See "Docs that follow the code" in README.md.
// Usage:
//   node scripts/quality/check-docs-sync.mjs                       commits not yet pushed (fails) and uncommitted changes (only listed)
//   node scripts/quality/check-docs-sync.mjs --staged --message-file=F   the commit being made (the commit-msg hook)
//   node scripts/quality/check-docs-sync.mjs --range=A..B          a range of commits; in GitHub Actions the range comes from the event
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { docsCheckedLines, formatDocsSync, ruleStates, validateDocsMap } from "./docs-sync.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")

/** @param {string} message */
function usageError(message) {
  console.error(`docs-sync: ${message}`)
  process.exit(2)
}

/** @param {string[]} args @returns {string | null} */
function git(args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  return res.status === 0 ? res.stdout.trim() : null
}

/** @param {string | null} text */
const lines = (text) => (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

const map = JSON.parse(readFileSync(join(root, "quality", "docs-map.json"), "utf8"))
const problems = validateDocsMap(map)
if (problems.length > 0) usageError(`invalid quality/docs-map.json:\n  ${problems.join("\n  ")}`)

const arg = (/** @type {string} */ name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null

/** The commit range of the GitHub Actions event, or null when the event has none (schedule, manual run, new branch). */
function eventRange() {
  const path = process.env.GITHUB_EVENT_PATH
  if (!path || !existsSync(path)) return null
  const event = JSON.parse(readFileSync(path, "utf8"))
  if (event.pull_request) return `${event.pull_request.base.sha}..${event.pull_request.head.sha}`
  if (event.before && event.after && !/^0+$/.test(event.before)) return `${event.before}..${event.after}`
  return null
}

/** @param {string} range */
function checkRange(range) {
  const [from, to] = range.split("..")
  if (process.env.GITHUB_ACTIONS === "true" && [from, to].some((sha) => git(["cat-file", "-e", `${sha}^{commit}`]) === null)) {
    console.log(`docs-sync: SKIPPED the commits of ${range} are not in this checkout (a force push?)`)
    process.exit(0)
  }
  const changed = git(["diff", "--name-only", from, to])
  const messages = git(["log", "--format=%B%x00", range])
  if (changed === null || messages === null) usageError(`git could not read the range ${range}; is the history fetched (fetch-depth: 0)?`)
  return ruleStates(map.rules, lines(changed), docsCheckedLines((messages ?? "").split("\0")))
}

if (process.argv.includes("--staged")) {
  const messageFile = arg("message-file")
  if (!messageFile) usageError("--staged needs --message-file=<file>")
  // Lines starting with # are git's own help text in the editor, not part of the message.
  const message = readFileSync(/** @type {string} */ (messageFile), "utf8").split(/\r?\n/).filter((l) => !l.startsWith("#")).join("\n")
  const states = ruleStates(map.rules, lines(git(["diff", "--cached", "--name-only"])), docsCheckedLines([message]))
  console.log(formatDocsSync({ states, scope: "this commit" }))
  process.exit(states.some((s) => s.status === "open") ? 1 : 0)
}

const range = arg("range") ?? (process.env.GITHUB_ACTIONS === "true" ? eventRange() : null)
if (process.env.GITHUB_ACTIONS === "true" && !range) {
  console.log("docs-sync: SKIPPED this run has no range of new commits (a scheduled or manual run, or a new branch)")
  process.exit(0)
}
if (range) {
  const states = checkRange(range)
  console.log(formatDocsSync({ states, scope: range }))
  process.exit(states.some((s) => s.status === "open") ? 1 : 0)
}

const upstream = git(["rev-parse", "--verify", "--quiet", "@{upstream}"]) ?? git(["rev-parse", "--verify", "--quiet", "origin/main"])
const head = git(["rev-parse", "HEAD"])
const states = upstream && head && upstream !== head ? checkRange(`${upstream}..${head}`) : []
const uncommitted = [...lines(git(["diff", "--name-only", "HEAD"])), ...lines(git(["ls-files", "--others", "--exclude-standard"]))]
const pending = ruleStates(map.rules, uncommitted, new Map()).filter((s) => s.status === "open")
console.log(formatDocsSync({ states, pending, scope: upstream ? "commits not yet pushed" : "no upstream branch" }))
process.exit(states.some((s) => s.status === "open") ? 1 : 0)
