// Puts the Node runtime for the background worker in src-tauri/node/ (Windows builds bundle it).
// Downloads a pinned Node release from nodejs.org and checks it against the checksum below.
// Offline: set LLM_WIKI_NODE_ZIP to the path of the same zip file. Other platforms: nothing to do
// (the worker uses Node from PATH there for now).
// Usage: node scripts/fetch-node.mjs [--force]
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const VERSION = "v22.22.0"
// From https://nodejs.org/dist/v22.22.0/SHASUMS256.txt
const SHA256 = {
  x64: "c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a",
  arm64: "5b44fd410df7b4cd0a1891a05a7b606f8fb7d8786a94997b996a372e82478d7a",
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const targetDir = path.join(root, "src-tauri", "node")
const stampPath = path.join(targetDir, "VERSION")

if (process.platform !== "win32") {
  console.log("fetch-node: not Windows, nothing to bundle")
  process.exit(0)
}
const arch = process.env.LLM_WIKI_NODE_ARCH ?? process.arch
const expected = SHA256[arch]
if (!expected) throw new Error(`fetch-node: no pinned Node build for architecture ${arch}`)
const stamp = `${VERSION} win-${arch}`

if (
  !process.argv.includes("--force") &&
  existsSync(path.join(targetDir, "node.exe")) &&
  existsSync(stampPath) &&
  readFileSync(stampPath, "utf8").trim() === stamp
) {
  console.log(`fetch-node: ${stamp} already in place`)
  process.exit(0)
}

const name = `node-${VERSION}-win-${arch}`
const work = mkdtempSync(path.join(os.tmpdir(), "llm-wiki-node-"))
try {
  let zipPath = process.env.LLM_WIKI_NODE_ZIP
  if (zipPath) {
    console.log(`fetch-node: using ${zipPath}`)
  } else {
    const url = `https://nodejs.org/dist/${VERSION}/${name}.zip`
    console.log(`fetch-node: downloading ${url}`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`fetch-node: download failed: HTTP ${response.status}`)
    zipPath = path.join(work, `${name}.zip`)
    writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()))
  }

  const actual = createHash("sha256").update(readFileSync(zipPath)).digest("hex")
  if (actual !== expected) {
    throw new Error(`fetch-node: checksum mismatch for ${zipPath}: expected ${expected}, got ${actual}`)
  }

  // Windows 10 and later ship bsdtar, which reads zip files.
  execFileSync("tar", ["-xf", zipPath, "-C", work, `${name}/node.exe`, `${name}/LICENSE`], { stdio: "inherit" })

  mkdirSync(targetDir, { recursive: true })
  for (const file of ["node.exe", "LICENSE"]) {
    // Copy, not rename: the temp folder may be on another drive.
    copyFileSync(path.join(work, name, file), path.join(targetDir, file))
  }
  writeFileSync(stampPath, `${stamp}\n`)
  console.log(`fetch-node: ${stamp} -> ${targetDir}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
