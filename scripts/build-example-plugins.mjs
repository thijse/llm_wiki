// Bundles example Node plugins into self-contained .mjs files (no runtime node_modules).
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pluginFolders = [
  "examples/plugins/tag-index-node",
  "examples/plugins/semantic-linker-node",
  "examples/plugins/folder-importer-node",
]

for (const rel of pluginFolders) {
  const pluginDir = path.join(root, rel)
  await build({
    configFile: false,
    root,
    logLevel: "warn",
    resolve: { alias: { "@": path.join(root, "src") } },
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: path.join(pluginDir, "src/worker.ts"),
      outDir: pluginDir,
      emptyOutDir: false,
      target: "node22",
      sourcemap: false,
      rolldownOptions: { output: { entryFileNames: "worker.mjs", format: "es", codeSplitting: false } },
    },
  })
  console.log(`built ${path.join(pluginDir, "worker.mjs")}`)
}
