#!/usr/bin/env node
// @ts-check
// Usage: node scripts/quality/check-ipc.mjs [--json]
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { candidateFiles, checkContract, extractInvokeCalls, parseCommandSignatures, parseRegistry } from "./ipc-contract.mjs"

const root = join(fileURLToPath(import.meta.url), "..", "..", "..")
const rustSrc = join(root, "src-tauri", "src")
const frontendSrc = join(root, "src")

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
  })
}

const registryPaths = parseRegistry(readFileSync(join(rustSrc, "lib.rs"), "utf8"))
if (registryPaths.length === 0) {
  console.error("check-ipc: no generate_handler! list found in src-tauri/src/lib.rs")
  process.exit(2)
}

/** @type {Map<string, ReturnType<typeof parseCommandSignatures>>} */
const signatureCache = new Map()
/** @param {string} file */
function signaturesOf(file) {
  let sigs = signatureCache.get(file)
  if (!sigs) {
    sigs = parseCommandSignatures(readFileSync(file, "utf8"))
    signatureCache.set(file, sigs)
  }
  return sigs
}

/** @type {Map<string, string | null>} */
const renameAll = new Map()
const commands = registryPaths.map((path) => {
  const name = path.split("::").pop() ?? path
  const file = candidateFiles(path).map((f) => join(rustSrc, f)).find((f) => existsSync(f))
  const sig = file ? signaturesOf(file).get(name) : undefined
  if (sig) renameAll.set(name, sig.renameAll)
  return { name, path, params: sig ? sig.params : null }
})

const calls = walk(frontendSrc)
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.includes(`${sep}test-helpers${sep}`))
  .flatMap((f) => extractInvokeCalls(readFileSync(f, "utf8"), relative(root, f).split(sep).join("/")))

const { findings, unchecked, unused } = checkContract(commands, calls, renameAll)
const unresolved = commands.filter((c) => c.params === null).map((c) => c.path)

if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(findings, null, 2) + "\n")
} else {
  for (const f of findings) console.log(`error ${f.rule}: ${f.path}:${f.line}: ${f.message}`)
  console.log(
    `check-ipc: ${commands.length} commands, ${calls.length} invoke calls, ${findings.length} problems; ` +
      `${unchecked.length} calls with a computed name or payload, ${unresolved.length} commands without a parsed signature, ` +
      `${unused.length} commands not invoked from src/`,
  )
  if (process.argv.includes("--verbose")) {
    for (const c of unchecked) console.log(`  unchecked: ${c.file}:${c.line} ${c.command ?? "(computed name)"}`)
    for (const p of unresolved) console.log(`  unresolved signature: ${p}`)
    for (const n of unused) console.log(`  not invoked: ${n}`)
  }
}
process.exit(findings.length > 0 ? 1 : 0)
