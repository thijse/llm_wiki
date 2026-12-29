#!/usr/bin/env node
// @ts-check
// The AGENTS.md conventions as checks: description comments, translated screen text, and plain wording.
// Usage: node scripts/quality/check-conventions.mjs --check=docs|ui-text|wording [--json]
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { findMissingRustDocs, findMissingTsDocs } from "./doc-comments.mjs"
import { findInJsonStrings, findInMarkdown } from "./plain-language.mjs"
import { findHardcodedUiText } from "./ui-text.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")
const SKIP_DIRS = new Set(["node_modules", "dist", "target", "bin", "obj", ".git"])

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : walk(join(dir, entry.name))
    return [join(dir, entry.name)]
  })
}

/** @param {string} file */
const rel = (file) => relative(root, file).split(sep).join("/")
/** @param {string} file */
const isTsSource = (file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts") && !/\.test\.tsx?$/.test(file) && !file.includes(`${sep}test-helpers${sep}`)

/** Text fields in plugin manifests and settings schemas that the app shows to people. */
const PLUGIN_TEXT_KEYS = new Set(["title", "description", "label", "placeholder", "help", "summary", "name"])

const checks = {
  docs: () => [
    ...walk(join(root, "src")).filter(isTsSource).flatMap((f) => findMissingTsDocs(readFileSync(f, "utf8"), rel(f))),
    ...walk(join(root, "src-tauri", "src")).filter((f) => f.endsWith(".rs")).flatMap((f) => findMissingRustDocs(readFileSync(f, "utf8"), rel(f))),
  ],
  "ui-text": () => walk(join(root, "src")).filter((f) => f.endsWith(".tsx") && isTsSource(f)).flatMap((f) => findHardcodedUiText(readFileSync(f, "utf8"), rel(f))),
  wording: () => {
    // English only: the other READMEs and bundles are translations, and the word list is English.
    const markdown = [
      ...["README.md", "AGENTS.md", "scripts/quality/README.md", "mcp-server/README.md"].map((p) => join(root, p)).filter(existsSync),
      ...walk(join(root, "docs")),
      ...walk(join(root, ".github", "instructions")),
      ...walk(join(root, "examples", "plugins")),
    ].filter((f) => f.endsWith(".md"))
    const pluginJson = walk(join(root, "examples", "plugins")).filter((f) => f.endsWith("plugin.json") || (f.includes(`${sep}schemas${sep}`) && f.endsWith(".json")))
    const english = join(root, "src", "i18n", "en.json")
    return [
      ...markdown.flatMap((f) => findInMarkdown(readFileSync(f, "utf8"), rel(f))),
      ...pluginJson.flatMap((f) => findInJsonStrings(readFileSync(f, "utf8"), rel(f), PLUGIN_TEXT_KEYS)),
      ...findInJsonStrings(readFileSync(english, "utf8"), rel(english), null),
    ]
  },
}

const name = process.argv.find((a) => a.startsWith("--check="))?.slice("--check=".length) ?? ""
if (!(name in checks)) {
  console.error(`check-conventions: use --check=${Object.keys(checks).join("|")}`)
  process.exit(2)
}
const findings = checks[/** @type {keyof typeof checks} */ (name)]()
if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(findings, null, 2) + "\n")
} else {
  for (const f of findings) console.log(`${f.path}:${f.line}  ${f.rule}  ${f.message}`)
  console.log(`check-conventions ${name}: ${findings.length} findings`)
}
process.exit(findings.length > 0 ? 1 : 0)
