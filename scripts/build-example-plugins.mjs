// Bundles example Node plugins into self-contained .mjs files and stages shippable plugin packages in dist-plugins/.
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pluginFolders = [
  "examples/plugins/tag-index-node",
  "examples/plugins/semantic-linker-node",
  "examples/plugins/overview-builder-node",
  "examples/plugins/folder-importer-node",
  "examples/plugins/teams-people-node",
  "examples/plugins/teams-chats-node",
  "examples/plugins/git-repo-importer-node",
  "examples/plugins/ai-chats-importer-node",
  "examples/plugins/azure-devops-node",
  "examples/plugins/documents-importer-node",
  "examples/plugins/triage-template-node",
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

if (process.platform === "win32") {
  const csproj = path.join(root, "plugins-dotnet", "LlmWiki.OutlookConnector", "LlmWiki.OutlookConnector.csproj")
  const mailBin = path.join(root, "examples", "plugins", "outlook-mail-csharp", "bin")
  const meetingsBin = path.join(root, "examples", "plugins", "outlook-meetings-csharp", "bin")
  const peopleBin = path.join(root, "examples", "plugins", "outlook-people-csharp", "bin")
  try {
    execFileSync(
      "dotnet",
      ["publish", csproj, "-c", "Release", "-o", mailBin, "-p:PublishReadyToRun=false", "--nologo", "-v", "quiet"],
      { stdio: "inherit", windowsHide: true },
    )
    for (const destBin of [meetingsBin, peopleBin]) {
      await fs.rm(destBin, { recursive: true, force: true })
      await fs.cp(mailBin, destBin, { recursive: true })
    }
    console.log("built C# Outlook Mail, Meetings, and People connectors")
  } catch (err) {
    console.warn("[build:plugins] skipping C# plugin publish (dotnet unavailable or failed):", err instanceof Error ? err.message : String(err))
  }
}

// Python plugins import the SDK from a copy next to worker.py, because the host installs a plugin folder as it is.
const pythonSdkDir = path.join(root, "plugins-python", "llm_wiki_plugin_sdk")
for (const child of await fs.readdir(path.join(root, "examples", "plugins"), { withFileTypes: true })) {
  const pluginDir = path.join(root, "examples", "plugins", child.name)
  const workerPy = await fs.readFile(path.join(pluginDir, "worker.py"), "utf8").catch(() => "")
  if (!child.isDirectory() || !/^\s*from llm_wiki_plugin_sdk\b/m.test(workerPy)) continue
  const dest = path.join(pluginDir, "llm_wiki_plugin_sdk")
  await fs.rm(dest, { recursive: true, force: true })
  await fs.cp(pythonSdkDir, dest, { recursive: true, filter: (p) => path.basename(p) !== "__pycache__" })
  console.log(`copied Python SDK into ${dest}`)
}

// Stage bundled plugin packages into dist-plugins/ (skipping src/ folders and any C# plugin not yet compiled).
const distPlugins = path.join(root, "dist-plugins")
await fs.rm(distPlugins, { recursive: true, force: true })
await fs.mkdir(distPlugins, { recursive: true })

const examplesRoot = path.join(root, "examples", "plugins")
const children = await fs.readdir(examplesRoot, { withFileTypes: true })
for (const child of children) {
  if (!child.isDirectory() || child.name === "shared") continue
  const srcDir = path.join(examplesRoot, child.name)
  const manifestPath = path.join(srcDir, "plugin.json")
  const manifestRaw = await fs.readFile(manifestPath, "utf8").catch(() => null)
  if (!manifestRaw) continue
  const manifest = JSON.parse(manifestRaw)
  if (manifest?.runtime?.kind === "process" && typeof manifest.runtime.executable === "string") {
    const exePath = path.join(srcDir, manifest.runtime.executable)
    const exeStat = await fs.stat(exePath).catch(() => null)
    if (!exeStat) continue
  }
  const destDir = path.join(distPlugins, child.name)
  await fs.cp(srcDir, destDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== "src" && path.basename(p) !== "__pycache__",
  })
}
console.log(`staged bundled plugins in ${distPlugins}`)
