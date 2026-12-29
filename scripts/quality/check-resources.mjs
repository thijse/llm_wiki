#!/usr/bin/env node
// @ts-check
// Checks that every file the Tauri configs bundle with the app is in git or made by the app's build command.
// A clean checkout (CI) fails without this; a developer's copy still has the folders from earlier builds.
// Usage: node scripts/quality/check-resources.mjs [--json]
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkResources } from "./bundled-resources.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")

// Bundled files that git does not store, and the step of the build command that makes each one.
const producers = {
  "mcp-server/package.json": "npm --prefix mcp-server ci",
  "mcp-server/node_modules": "npm --prefix mcp-server ci",
  "mcp-server/dist": "npm run mcp:build",
  "dist-worker": "npm run build:worker",
  "dist-plugins": "npm run build:plugins",
  "src-tauri/node/node.exe": "npm run fetch:node",
  "src-tauri/node/LICENSE": "npm run fetch:node",
}

const configs = readdirSync(join(root, "src-tauri"))
  .filter((name) => /^tauri(\.[\w-]+)?\.conf\.json$/.test(name))
  .sort()
  .map((name) => ({ file: `src-tauri/${name}`, json: JSON.parse(readFileSync(join(root, "src-tauri", name), "utf8")) }))
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {}

/** Whether git stores the file, or any file inside the folder. @param {string} path */
function tracked(path) {
  const res = spawnSync("git", ["ls-files", "--", path], { cwd: root, encoding: "utf8" })
  return res.status === 0 && res.stdout.trim() !== ""
}

const findings = checkResources({ configs, tracked, scripts, producers })
if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(findings, null, 2) + "\n")
} else {
  for (const f of findings) console.log(`error ${f.rule}: ${f.path}: ${f.message}`)
  console.log(`check-resources: ${configs.length} Tauri configs, ${findings.length} problems`)
}
process.exit(findings.length > 0 ? 1 : 0)
