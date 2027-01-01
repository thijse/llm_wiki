import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import { parsePluginManifest } from "@/lib/plugins/manifest"

const REPO_ROOT = path.resolve(__dirname, "../..")
const EXAMPLES_DIR = path.join(REPO_ROOT, "examples/plugins")

/**
 * Every example plugin directory under `examples/plugins/` (except `shared/`) must be listed here
 * with the test file that executes it end-to-end. This prevents new or renamed examples from
 * silently falling out of the test suite.
 */
const EXAMPLE_TEST_COVERAGE: Record<string, string> = {
  "ai-chats-importer-node": "src/worker/multi-connectors.test.ts",
  "azure-devops-node": "src/worker/multi-connectors.test.ts",
  "documents-importer-node": "src/worker/multi-connectors.test.ts",
  "folder-importer-node": "src/worker/phase7-plugins.test.ts",
  "git-repo-importer-node": "src/worker/multi-connectors.test.ts",
  "meeting-notes-python": "src/worker/plugin-host.test.ts",
  "outlook-mail-csharp": "src/worker/phase10-csharp-plugin.test.ts",
  "outlook-meetings-csharp": "src/worker/phase10-csharp-plugin.test.ts",
  "outlook-people-csharp": "src/worker/phase10-csharp-plugin.test.ts",
  "overview-builder-node": "src/worker/overview-builder.test.ts",
  "reading-stats-python": "src/worker/plugin-host.test.ts",
  "semantic-linker-node": "src/worker/phase7-plugins.test.ts",
  "tag-index-node": "src/worker/plugin-host.test.ts",
  "teams-chats-node": "src/worker/multi-connectors.test.ts",
  "teams-people-node": "src/worker/multi-connectors.test.ts",
  "triage-template-node": "src/worker/multi-connectors.test.ts",
}

describe("Example plugins test-suite coverage and build parity", () => {
  const dirs = fs
    .readdirSync(EXAMPLES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "shared")
    .map((d) => d.name)
    .sort()

  it("includes every example plugin directory in EXAMPLE_TEST_COVERAGE and verifies its test file exists", () => {
    expect(dirs).toEqual(Object.keys(EXAMPLE_TEST_COVERAGE).sort())
    for (const [pluginDir, testRelPath] of Object.entries(EXAMPLE_TEST_COVERAGE)) {
      const testPath = path.join(REPO_ROOT, testRelPath)
      expect(fs.existsSync(testPath), `Missing test file ${testRelPath} for ${pluginDir}`).toBe(true)
    }
  })

  it("validates manifest, schemas/config.json tooltips, and build artifacts for every example plugin", () => {
    const buildScript = fs.readFileSync(path.join(REPO_ROOT, "scripts/build-example-plugins.mjs"), "utf8")

    for (const dirName of dirs) {
      const pluginDir = path.join(EXAMPLES_DIR, dirName)
      const manifestRaw = fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")
      const manifest = parsePluginManifest(JSON.parse(manifestRaw))

      expect(manifest.id).toBeTruthy()
      expect(manifest.commands.length).toBeGreaterThan(0)
      expect(Array.isArray(manifest.subscriptions) && manifest.subscriptions.length > 0).toBe(true)

      if (manifest.configuration?.schema) {
        const schemaPath = path.join(pluginDir, manifest.configuration.schema)
        const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
          properties?: Record<string, { description?: string; help?: string }>
        }
        for (const [key, prop] of Object.entries(schema.properties ?? {})) {
          expect(prop.description?.trim(), `${dirName} setting "${key}" missing description`).toBeTruthy()
          expect(prop.help?.trim(), `${dirName} setting "${key}" missing help tooltip`).toBeTruthy()
        }
      }

      if (manifest.runtime.kind === "node") {
        expect(buildScript, `${dirName} missing from scripts/build-example-plugins.mjs`).toContain(dirName)
        const entry = path.join(pluginDir, manifest.runtime.entry ?? "worker.mjs")
        expect(fs.existsSync(entry), `${dirName} missing built ${manifest.runtime.entry}`).toBe(true)
        expect(fs.statSync(entry).size).toBeGreaterThan(0)
      } else if (manifest.runtime.kind === "python") {
        const scriptArg = manifest.runtime.args?.find((a) => a.endsWith(".py"))
        expect(scriptArg, `${dirName} missing .py script arg`).toBeTruthy()
        const scriptPath = path.join(pluginDir, scriptArg!)
        expect(fs.existsSync(scriptPath)).toBe(true)
        if (/^\s*from llm_wiki_plugin_sdk\b/m.test(fs.readFileSync(scriptPath, "utf8"))) {
          expect(buildScript, "scripts/build-example-plugins.mjs must copy the Python SDK").toContain("plugins-python")
        }
      }
    }
  })
})
