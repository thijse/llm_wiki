#!/usr/bin/env node
// @ts-check
// Usage: node scripts/quality/check-silent-catch.mjs [--json]
import { readFileSync, readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { findSilentCatches } from "./silent-catch.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
  })
}

const findings = walk(join(root, "src"))
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts") && !/\.test\.tsx?$/.test(f) && !f.includes(`${sep}test-helpers${sep}`))
  .flatMap((f) => findSilentCatches(readFileSync(f, "utf8"), relative(root, f).split(sep).join("/")))

if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(findings, null, 2) + "\n")
} else {
  for (const f of findings) console.log(`${f.path}:${f.line}  ${f.message}`)
  console.log(`check-silent-catch: ${findings.length} handlers that drop an error`)
}
process.exit(findings.length > 0 ? 1 : 0)
