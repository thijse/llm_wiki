// Builds the background worker (src/worker/main.ts) into one Node file: dist-worker/worker.mjs.
// Usage: node scripts/build-worker.mjs [--out <folder>] [--watch]
import path from "node:path"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const outIndex = args.indexOf("--out")
const outDir = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : path.join(root, "dist-worker")
const watch = args.includes("--watch")
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version

const started = Date.now()
await build({
  configFile: false,
  root,
  logLevel: "warn",
  resolve: { alias: { "@": path.join(root, "src") } },
  define: { __APP_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: path.join(root, "src/worker/main.ts"),
    outDir,
    emptyOutDir: true,
    target: "node22",
    sourcemap: true,
    watch: watch ? {} : null,
    rolldownOptions: { output: { entryFileNames: "worker.mjs", format: "es", codeSplitting: false } },
  },
})
if (!watch) console.log(`worker built in ${Date.now() - started} ms: ${path.join(outDir, "worker.mjs")}`)
