#!/usr/bin/env node
// @ts-check
// Files that keep changing in the same commits ("change coupling"), from the git history.
// Usage: node scripts/quality/change-coupling.mjs [--commits=1000] [--max-files=12] [--min-shared=5] [--top=25]
// A commit count, not a date: commits taken over from other forks keep old dates, so `git log --since` stops early.
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { couplings, parseCommits } from "./coupling.mjs"

/**
 * @param {string} name
 * @param {string} fallback
 */
function option(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

const commitCount = option("commits", "1000")
const maxFiles = Number(option("max-files", "12"))
const minShared = Number(option("min-shared", "5"))
const top = Number(option("top", "25"))
const root = resolve(fileURLToPath(import.meta.url), "..", "..", "..")
const git = spawnSync("git", ["log", `--max-count=${commitCount}`, "--no-merges", "--no-renames", "--name-only", "--format=--%h", "--", "src", "src-tauri/src", "mcp-server/src"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
})
if (git.status !== 0) {
  console.error(`change-coupling: git log failed: ${git.stderr.trim()}`)
  process.exit(2)
}
const result = couplings(parseCommits(git.stdout), { maxFiles, minShared })
console.log(`change-coupling: ${result.commits} of the last ${commitCount} commits touch code, ${result.used} with 2 to ${maxFiles} code files, ${result.pairs.length} pairs changed together ${minShared} times or more`)
console.log("Pairs near 100% nearly always change together. Check whether they repeat a rule that should live in one place, or copy a data shape by hand.")
for (const p of result.pairs.slice(0, top)) {
  console.log(`${String(p.degree).padStart(4)}%  ${String(p.shared).padStart(3)}x  ${p.acrossLanguages ? "TS+Rust  " : ""}${p.a}  +  ${p.b}`)
}
