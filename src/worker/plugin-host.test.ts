import { AsyncLocalStorage } from "node:async_hooks"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import {
  checkNodeVersionRequirement,
  parsePluginManifest,
  validatePromptPlaceholders,
} from "@/lib/plugins/manifest"
import { ResourceCoordinator } from "@/lib/plugins/resources"
import { applyRunOp, createRunStops, type RunRecord } from "@/lib/runs"
import { installWorkflowPorts } from "@/ports"
import { PluginRegistry } from "./plugin-registry"
import { PluginRunner, type HostBridge } from "./plugin-runner"
import { createWorkerPorts } from "./ports"
import { createReviewService } from "./review-service"

const REPO_ROOT = path.resolve(__dirname, "../..")
const NODE_EXAMPLE_DIR = path.join(REPO_ROOT, "examples/plugins/tag-index-node")
const PYTHON_EXAMPLE_DIR = path.join(REPO_ROOT, "examples/plugins/reading-stats-python")

const writeAuthorsRecorded: Array<{ path: string; who: WriteAuthor | undefined }> = []

vi.mock("@/commands/fs", () => ({
  createDirectory: async (dir: string) => {
    await fs.mkdir(dir, { recursive: true })
  },
  fileExists: async (p: string) => fs.access(p).then(() => true, () => false),
  writeFileAtomic: async (filePath: string, content: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  },
  listDirectory: async (dir: string) => {
    const walk = async (current: string): Promise<Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>> => {
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
      const out = []
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue
        const full = path.join(current, entry.name).replace(/\\/g, "/")
        if (entry.isDirectory()) {
          out.push({ name: entry.name, path: full, is_dir: true, children: await walk(full) })
        } else {
          out.push({ name: entry.name, path: full, is_dir: false })
        }
      }
      return out
    }
    return walk(dir)
  },
  readFile: async (filePath: string) => fs.readFile(filePath, "utf8"),
  writeFile: async (filePath: string, content: string) => {
    writeAuthorsRecorded.push({ path: filePath.replace(/\\/g, "/"), who: currentWriteAuthor() })
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  },
  deleteFile: async (filePath: string) => {
    writeAuthorsRecorded.push({ path: filePath.replace(/\\/g, "/"), who: currentWriteAuthor() })
    await fs.rm(filePath, { force: true })
  },
  searchProject: async () => ({ results: [] }),
}))

describe("plugin manifest, resources, and host execution", () => {
  let tempRoot = ""
  let pluginRoot = ""
  let projectDir = ""
  let runRecords: Map<string, RunRecord>
  let runStops: ReturnType<typeof createRunStops>

  beforeEach(async () => {
    writeAuthorsRecorded.length = 0
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-plugin-host-"))
    pluginRoot = path.join(tempRoot, "plugins")
    projectDir = path.join(tempRoot, "project")
    await fs.mkdir(path.join(projectDir, "wiki/concepts"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, "wiki/concepts/alpha.md"),
      [
        "---",
        "type: concept",
        'title: "Alpha Architecture"',
        "tags: [architecture, core, stub]",
        "---",
        "",
        "# Alpha Architecture",
        "",
        "Alpha explains how modular systems stay clean over time.",
      ].join("\n"),
      "utf8",
    )
    await fs.writeFile(
      path.join(projectDir, "wiki/concepts/beta.md"),
      [
        "---",
        "type: concept",
        'title: "Beta Protocol"',
        "tags: [architecture]",
        "---",
        "",
        "# Beta Protocol",
        "",
        "Beta handles structured messages over standard streams.",
      ].join("\n"),
      "utf8",
    )

    const als = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({
      run: (who, fn) => als.run(who, fn),
      get: () => als.getStore(),
    })

    runRecords = new Map<string, RunRecord>()
    runStops = createRunStops()
    const publish = () => {}
    const reviews = createReviewService(publish)
    let currentRuns: RunRecord[] = []
    const worker = createWorkerPorts(
      publish,
      reviews,
      (op) => {
        const res = applyRunOp(currentRuns, op)
        currentRuns = res.runs
        runRecords.clear()
        for (const r of currentRuns) runRecords.set(r.id, r)
      },
      runStops,
    )
    installWorkflowPorts(worker.ports)
  })

  afterEach(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("validates manifests, Node versions, and prompt placeholders", () => {
    expect(() =>
      parsePluginManifest({
        manifestVersion: 1,
        id: "bad:colon",
        name: "Bad",
        version: "0.1.0",
        runtime: { kind: "node", entry: "worker.mjs" },
      }),
    ).toThrow(/colons/)

    expect(() =>
      parsePluginManifest({
        manifestVersion: 1,
        id: "escape",
        name: "Bad",
        version: "0.1.0",
        runtime: { kind: "node", entry: "../outside.mjs" },
      }),
    ).toThrow(/inside the plugin folder/)

    // A suggestions file must point at another managed file of the same plugin.
    const withSuggestions = (target: string) => ({
      manifestVersion: 1,
      id: "rules-plugin",
      name: "Rules",
      version: "0.1.0",
      runtime: { kind: "node", entry: "worker.mjs" },
      managedFiles: [
        { id: "rules", title: "Rules", path: ".llm-wiki/rules.json" },
        { id: "rule-ideas", title: "Ideas", path: ".llm-wiki/rule-ideas.json", suggestsFor: { file: target, list: "rules" } },
      ],
    })
    expect(parsePluginManifest(withSuggestions("rules")).managedFiles?.[1].suggestsFor).toEqual({ file: "rules", list: "rules" })
    expect(() => parsePluginManifest(withSuggestions("missing"))).toThrow(/another managed file/)
    expect(() => parsePluginManifest(withSuggestions("rule-ideas"))).toThrow(/another managed file/)
    const withApply = (command: string) => ({
      ...withSuggestions("rules"),
      commands: [{ id: "run", title: "Run" }, { id: "apply-rules", title: "Apply" }],
      managedFiles: [
        { id: "rules", title: "Rules", path: ".llm-wiki/rules.json" },
        { id: "rule-ideas", title: "Ideas", path: ".llm-wiki/rule-ideas.json", suggestsFor: { file: "rules", list: "rules", applyCommand: command } },
      ],
    })
    expect(parsePluginManifest(withApply("apply-rules")).managedFiles?.[1].suggestsFor?.applyCommand).toBe("apply-rules")
    expect(() => parsePluginManifest(withApply("missing"))).toThrow(/is not a command/)

    expect(checkNodeVersionRequirement(">=99.0.0", "22.14.0").ok).toBe(false)
    expect(checkNodeVersionRequirement(">=22.0.0", "22.14.0").ok).toBe(true)
    expect(validatePromptPlaceholders("Hello {{project}} and {{unknown_var}}")).toEqual(["unknown_var"])
  })

  it("serializes shared resources and deduplicates repeat-safe idempotency keys", async () => {
    const coord = new ResourceCoordinator()
    const order: string[] = []
    let waitingSeen = ""

    const releaseFirst = await coord.acquire({
      runId: "r1",
      holderLabel: "First Plugin",
      resources: ["outlook"],
    })
    const secondPromise = coord.acquire({
      runId: "r2",
      holderLabel: "Second Plugin",
      resources: ["outlook"],
      onWaiting: (res, heldBy) => {
        waitingSeen = `${res}:${heldBy.holderLabel}`
      },
    }).then((rel) => {
      order.push("r2-acquired")
      rel()
    })

    expect(waitingSeen).toBe("outlook:First Plugin")
    order.push("r1-releasing")
    releaseFirst()
    await secondPromise
    expect(order).toEqual(["r1-releasing", "r2-acquired"])

    let calls = 0
    const [a, b] = await Promise.all([
      coord.runOnceByKey("sync-1", async () => {
        calls += 1
        await new Promise((r) => setTimeout(r, 30))
        return 42
      }),
      coord.runOnceByKey("sync-1", async () => {
        calls += 1
        return 99
      }),
    ])
    expect(calls).toBe(1)
    expect(a).toBe(42)
    expect(b).toBe(42)
  })

  it("installs, configures, previews, runs, and stops both Node (SDK) and Python (no-SDK) example plugins", async () => {
    const registry = new PluginRegistry(pluginRoot)
    const assignedJobs: string[] = []
    const releasedJobs: Array<{ runId: string; terminate: boolean }> = []
    const credentials = new Map<string, string>([["tag-index:webhookSecret", "secret-token-123"]])

    const hostBridge: HostBridge = {
      assignJob: async (runId) => {
        assignedJobs.push(runId)
      },
      releaseJob: async (runId, terminate) => {
        releasedJobs.push({ runId, terminate })
      },
      getCredential: async (pluginId, key) => credentials.get(`${pluginId}:${key}`) ?? null,
    }

    const nodeInstalled = await registry.installFromFolder(NODE_EXAMPLE_DIR)
    const pyInstalled = await registry.installFromFolder(PYTHON_EXAMPLE_DIR)
    expect(nodeInstalled.manifest.id).toBe("tag-index")
    expect(pyInstalled.manifest.id).toBe("reading-stats")
    expect(registry.list().map((p) => p.manifest.id)).toEqual(["reading-stats", "tag-index"])

    const addenda = await registry.readEnabledSchemaAddenda()
    expect(addenda).toHaveLength(1)
    expect(addenda[0]?.pluginId).toBe("tag-index")

    // Configure tag-index: require at least 2 pages per tag, and check secret stripping.
    await registry.saveSettings({
      pluginId: "tag-index",
      scope: "project",
      projectPath: projectDir,
      values: {
        outputTitle: "Shared Tags",
        minPagesPerTag: 2,
        ignoredTags: "stub",
        webhookSecret: "should-never-be-saved-to-json",
      },
      prompts: {
        intro: "Tags in {{project}}.",
      },
    })
    const settingsOnDisk = await fs.readFile(path.join(pluginRoot, "settings/tag-index.json"), "utf8")
    expect(settingsOnDisk).not.toContain("should-never-be-saved-to-json")

    const runner = new PluginRunner(registry, hostBridge)

    // Health checks pass on both plugins.
    await expect(runner.checkHealth("tag-index", projectDir)).resolves.toEqual({ healthy: true })
    await expect(runner.checkHealth("reading-stats", projectDir)).resolves.toEqual({ healthy: true })

    // Preview (dryRun) logs without writing to disk.
    const previewRes = await runner.run({
      pluginId: "tag-index",
      projectPath: projectDir,
      command: "preview",
      dryRun: true,
    })
    expect(previewRes.state).toBe("done")
    await expect(fs.access(path.join(projectDir, "wiki/lists/tags-index.md"))).rejects.toThrow()

    // Real run of Node SDK plugin.
    const nodeRun1 = await runner.run({
      pluginId: "tag-index",
      projectPath: projectDir,
      checkHealthFirst: true,
    })
    expect(nodeRun1.state).toBe("done")
    expect(nodeRun1.stats?.credentialsLoaded).toBe(1)
    // Its "run" command is resumable: the run record says how to start it again; the preview's does not.
    expect(runRecords.get(nodeRun1.runId)?.resume).toEqual({ pluginId: "tag-index", command: "run" })
    expect(runRecords.get(previewRes.runId)?.resume).toBeUndefined()
    const tagPage = await fs.readFile(path.join(projectDir, "wiki/lists/tags-index.md"), "utf8")
    expect(tagPage).toContain("# Shared Tags")
    expect(tagPage).toContain("Tags in project.")
    expect(tagPage).toContain("## #architecture (2)")
    expect(tagPage).not.toContain("#core")
    expect(writeAuthorsRecorded.some((w) => w.who?.author === "plugin:tag-index")).toBe(true)

    // Second run on unchanged input writes nothing.
    const writesBeforeSecond = writeAuthorsRecorded.length
    const nodeRun2 = await runner.run({
      pluginId: "tag-index",
      projectPath: projectDir,
    })
    expect(nodeRun2.state).toBe("done")
    expect(writeAuthorsRecorded.length).toBe(writesBeforeSecond)

    // Real run of Python (no-SDK) plugin.
    const pyRun1 = await runner.run({
      pluginId: "reading-stats",
      projectPath: projectDir,
      checkHealthFirst: true,
    })
    expect(pyRun1.state).toBe("done")
    const statsPage = await fs.readFile(path.join(projectDir, "wiki/lists/reading-stats.md"), "utf8")
    expect(statsPage).toContain("<!-- reading-stats:summary:start -->")
    expect(statsPage).toContain("Pages counted: **2**")
    expect(writeAuthorsRecorded.some((w) => w.who?.author === "plugin:reading-stats")).toBe(true)

    const writesBeforePySecond = writeAuthorsRecorded.length
    await runner.run({
      pluginId: "reading-stats",
      projectPath: projectDir,
    })
    expect(writeAuthorsRecorded.length).toBe(writesBeforePySecond)

    // Stopping a running plugin cancels cleanly and marks the run stopped.
    const slowPromise = runner.run({
      pluginId: "tag-index",
      projectPath: projectDir,
      input: { simulateDelayMs: 1_000 },
      gracePeriodMs: 300,
    })
    await new Promise((r) => setTimeout(r, 150))
    const activeRun = Array.from(runRecords.values()).find((r) => r.state === "running")
    expect(activeRun).toBeDefined()
    if (activeRun) runStops.stop(activeRun.id)
    const stoppedRes = await slowPromise
    expect(stoppedRes.state).toBe("stopped")
    expect(assignedJobs.length).toBeGreaterThanOrEqual(4)
    expect(releasedJobs.length).toBeGreaterThanOrEqual(4)
  }, 30_000)

  it("installs and runs the Python SDK example (meeting-notes-python) through the real host", async () => {
    // Mirror scripts/build-example-plugins.mjs: the Python SDK is copied next to worker.py.
    const packageDir = path.join(tempRoot, "meeting-notes-python")
    await fs.cp(path.join(REPO_ROOT, "examples/plugins/meeting-notes-python"), packageDir, { recursive: true })
    await fs.cp(path.join(REPO_ROOT, "plugins-python/llm_wiki_plugin_sdk"), path.join(packageDir, "llm_wiki_plugin_sdk"), {
      recursive: true,
      filter: (p) => path.basename(p) !== "__pycache__",
    })

    const notesDir = path.join(tempRoot, "notes")
    await fs.mkdir(notesDir, { recursive: true })
    await fs.writeFile(path.join(notesDir, "2026-12-01 Planning.md"), "Attendees: Sara Lind, Jan Jansen\n\nQ1 roadmap agreed.", "utf8")
    await fs.writeFile(path.join(notesDir, "2026-12-02 Private sync.md"), "Not for the wiki.", "utf8")
    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/meeting-notes-rules.json"),
      '// My rules\n{\n  "version": 1,\n  "skipTitleWords": ["private"],\n  "tagRules": [],\n}\n',
      "utf8",
    )

    const registry = new PluginRegistry(pluginRoot)
    const installed = await registry.installFromFolder(packageDir)
    expect(installed.manifest.id).toBe("meeting-notes-importer")
    const runner = new PluginRunner(registry, {
      assignJob: async () => {},
      releaseJob: async () => {},
      getCredential: async () => null,
    })

    await expect(runner.checkHealth("meeting-notes-importer", projectDir)).resolves.toEqual({ healthy: true })

    const unconfigured = await runner.run({ pluginId: "meeting-notes-importer", projectPath: projectDir })
    expect(unconfigured.state).toBe("done")
    expect(unconfigured.needsAttention).toMatch(/Meeting Notes Importer/)

    await registry.saveSettings({
      pluginId: "meeting-notes-importer",
      scope: "project",
      projectPath: projectDir,
      values: { noteFolders: [{ path: notesDir, includeSubdirs: false }] },
    })
    const preview = await runner.run({
      pluginId: "meeting-notes-importer",
      projectPath: projectDir,
      command: "preview",
      dryRun: true,
    })
    expect(preview.state).toBe("done")
    expect(preview.summary).toContain("Preview: 1 note(s)")
    await expect(fs.access(path.join(projectDir, "wiki/lists/meeting-notes.md"))).rejects.toThrow()

    const run = await runner.run({ pluginId: "meeting-notes-importer", projectPath: projectDir })
    expect(run.state).toBe("done")
    expect(run.stats?.skipped).toBe(1)
    const indexPage = await fs.readFile(path.join(projectDir, "wiki/lists/meeting-notes.md"), "utf8")
    expect(indexPage).toContain("<!-- meeting-notes-importer:index:start -->")
    expect(indexPage).toContain("- 2026-12-01: Planning")
    expect(writeAuthorsRecorded.some((w) => w.who?.author === "plugin:meeting-notes-importer")).toBe(true)
  }, 30_000)
})
