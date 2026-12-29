#!/usr/bin/env node
// @ts-check
// Deep-level report on the translation bundles: keys no code seems to use, and translations that are still English.
// Usage: node scripts/quality/i18n-report.mjs [--top=40]
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { flatten, possiblyUnused, stillEnglish } from "./i18n-usage.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")
const i18nDir = join(root, "src", "i18n")
const top = Number(process.argv.find((a) => a.startsWith("--top="))?.slice(6) ?? "40")

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
}

const source = walk(join(root, "src"))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => readFileSync(f, "utf8"))
  .join("\n")
const english = flatten(JSON.parse(readFileSync(join(i18nDir, "en.json"), "utf8")))
const unused = possiblyUnused(english.map(([k]) => k), source)

console.log(`i18n-report: ${english.length} English keys`)
console.log(`\nPossibly unused (${unused.length}): no code names them, not even through a dynamic key. Check before deleting: a key can also be built in a way this report cannot see.`)
for (const key of unused.slice(0, top)) console.log(`  ${key}`)
if (unused.length > top) console.log(`  ... ${unused.length - top} more (--top=${unused.length})`)

for (const file of readdirSync(i18nDir).filter((f) => f.endsWith(".json") && f !== "en.json")) {
  const translated = new Map(flatten(JSON.parse(readFileSync(join(i18nDir, file), "utf8"))))
  const same = stillEnglish(english, translated)
  console.log(`\n${file}: ${same.length} texts of four words or more are the same as English`)
  for (const key of same.slice(0, top)) console.log(`  ${key}`)
}
