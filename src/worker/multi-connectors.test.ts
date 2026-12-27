import { AsyncLocalStorage } from "node:async_hooks"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { createRunStops } from "@/lib/runs"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { installWorkflowPorts } from "@/ports"
import { createWorkerAutomation } from "./automation-service"
import { PluginRegistry } from "./plugin-registry"
import { PluginRunner, type HostBridge } from "./plugin-runner"
import { createWorkerPorts } from "./ports"
import { createReviewService } from "./review-service"

const REPO_ROOT = path.resolve(__dirname, "../..")
const EXAMPLES_DIR = path.join(REPO_ROOT, "examples/plugins")

const mockEnqueueInactive = vi.hoisted(() => vi.fn(async () => ["t1"]))

vi.mock("@/commands/host", () => ({
  invoke: vi.fn(),
  loadStore: async () => ({ get: async () => ({}) }),
}))

vi.mock("@/commands/change-records", () => ({
  getChangeRecords: async () => [],
}))

vi.mock("@/lib/ingest-queue", () => ({
  enqueueInactiveProjectBatch: mockEnqueueInactive,
  getQueue: () => [],
  getQueueProjectId: () => "proj-mc",
}))

vi.mock("@/commands/fs", () => ({
  createDirectory: async (dir: string) => {
    await fs.mkdir(dir, { recursive: true })
  },
  fileExists: async (p: string) => {
    try {
      await fs.access(p)
      return true
    } catch {
      return false
    }
  },
  listDirectory: async (dir: string) => {
    const walk = async (
      current: string,
    ): Promise<Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>> => {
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
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  },
  writeFileAtomic: async (filePath: string, content: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  },
  deleteFile: async (filePath: string) => {
    await fs.rm(filePath, { force: true })
  },
}))

const noopBridge: HostBridge = {
  assignJob: async () => {},
  releaseJob: async () => {},
  getCredential: async () => null,
}

describe("Separate multi-connector plugins and after-activity triggers", () => {
  let tempRoot = ""
  let pluginRoot = ""
  let projectDir = ""
  let teamsExportDir = ""
  let aiExportDir = ""

  beforeEach(async () => {
    mockEnqueueInactive.mockClear()
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-mc-"))
    pluginRoot = path.join(tempRoot, "plugins")
    projectDir = path.join(tempRoot, "project")
    teamsExportDir = path.join(tempRoot, "teams-export")
    aiExportDir = path.join(tempRoot, "ai-export")

    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/project.json"),
      JSON.stringify({ id: "proj-mc", createdAt: 1 }),
      "utf8",
    )
    await fs.mkdir(path.join(projectDir, "wiki/people"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, "wiki/people/sara-lind.md"),
      '---\ntype: person\ntitle: "Sara Lind"\n---\n\n# Sara Lind\n\nPlatform architect.\n',
      "utf8",
    )

    await fs.mkdir(teamsExportDir, { recursive: true })
    await fs.writeFile(
      path.join(teamsExportDir, "people.json"),
      JSON.stringify([
        {
          id: "u1",
          displayName: "Lind, Sara",
          mail: "sara@example.org",
          jobTitle: "Principal Architect",
          department: "Systems",
        },
        {
          id: "u2",
          displayName: "Jan Jansen",
          mail: "jan@example.org",
          jobTitle: "Research Engineer",
        },
      ]),
      "utf8",
    )
    await fs.writeFile(
      path.join(teamsExportDir, "chats.json"),
      JSON.stringify([
        {
          id: "chat-1",
          chatType: "oneOnOne",
          participants: ["Lind, Sara", "Jan Jansen"],
          messages: [
            { id: "m1", senderName: "Jan Jansen", createdUtc: "2026-11-24T09:00:00Z", body: "<p>Did the bench test pass?</p>" },
            { id: "m2", senderName: "Lind, Sara", createdUtc: "2026-11-24T09:05:00Z", body: "<p>Yes, latency stayed below 40 ms.</p>" },
            { id: "m3", senderName: "Jan Jansen", createdUtc: "2026-11-24T09:10:00Z", body: "<p>Great, I will add the chart to the review notes.</p>" },
          ],
        },
        {
          id: "chat-short",
          chatType: "oneOnOne",
          participants: ["Elena Rostova", "Jan Jansen"],
          messages: [
            { id: "m4", senderName: "Elena Rostova", createdUtc: "2026-11-25T10:00:00Z", body: "Joining in 2 minutes!" },
          ],
        },
      ]),
      "utf8",
    )

    await fs.mkdir(aiExportDir, { recursive: true })
    await fs.writeFile(
      path.join(aiExportDir, "conversations.json"),
      JSON.stringify([
        {
          id: "conv-stream-sim",
          title: "Streaming Signal Generator",
          create_time: 1791244800, // 2026-10-06
          mapping: {
            n1: {
              message: {
                author: { role: "user" },
                create_time: 1791244801,
                content: { parts: ["Which lightweight libraries generate synthetic physiological waveforms?"] },
              },
            },
            n2: {
              message: {
                author: { role: "assistant" },
                create_time: 1791244805,
                content: { parts: ["You can combine a lumped-parameter state machine with noise synthesis."] },
              },
            },
          },
        },
      ]),
      "utf8",
    )

    const store = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({ run: (who, fn) => store.run(who, fn), get: () => store.getStore() })

    const publish = () => {}
    const reviewSvc = createReviewService(publish)
    const worker = createWorkerPorts(publish, reviewSvc, () => {}, createRunStops())
    worker.setSettings({
      project: { id: "proj-mc", name: "MC", path: projectDir.replace(/\\/g, "/") },
      llmConfig: {
        provider: "openai",
        apiKey: "sk-test",
        model: "gpt-test",
        ollamaUrl: "",
        customEndpoint: "",
        maxContextSize: 128_000,
      },
      providerConfigs: {},
      taskModelRouting: { chatPresetId: null, ingestPresetId: null },
      projectLlmOverride: { enabled: false, presetId: null, model: "" },
      customLlmPresets: [],
      embeddingConfig: {
        enabled: false,
        endpoint: "",
        apiKey: "",
        model: "",
        maxChunkChars: 1000,
        overlapChunkChars: 100,
        concurrency: 1,
        batchSize: 8,
      },
      multimodalConfig: {
        enabled: false,
        useMainLlm: true,
        provider: "openai",
        apiKey: "",
        model: "",
        ollamaUrl: "",
        customEndpoint: "",
        concurrency: 1,
      },
      mineruConfig: {
        enabled: false,
        backend: "local",
        localEndpoint: "",
        localToken: "",
        localBackend: "pipeline",
        localEffort: undefined,
        localParseMethod: "auto",
        localLanguage: "en",
        localFormulaEnabled: true,
        localTableEnabled: true,
        localImageAnalysis: false,
        localServerUrl: "",
        token: "",
        modelVersion: "vlm",
      },
      outputLanguage: "auto",
      sourceWatchConfig: normalizeSourceWatchConfig({}),
      proxyConfig: {
        enabled: false,
        url: "",
        bypassLocal: true,
        acceptInvalidCerts: false,
      },
      searchApiConfig: { provider: "searxng", apiKey: "" },
    })
    installWorkflowPorts(worker.ports)
  })

  afterEach(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("discovers bundled connectors, runs teams-people, and automatically chains teams-chats after completion", async () => {
    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const ids = registry.list().map((p) => p.manifest.id)

    expect(ids).toContain("outlook-mail")
    expect(ids).toContain("outlook-meetings")
    expect(ids).toContain("teams-people")
    expect(ids).toContain("teams-chats")
    expect(ids).toContain("git-repo-importer")
    expect(ids).toContain("ai-chats-importer")
    expect(ids).toContain("folder-importer")

    // Bundled plugins cannot be uninstalled, only disabled/enabled.
    await expect(registry.uninstall("teams-people")).rejects.toThrow(/disable it instead/i)

    await registry.saveSettings({
      pluginId: "teams-people",
      scope: "project",
      projectPath: projectDir,
      values: { exportFolder: teamsExportDir, updatePersonPages: true, dataClass: "internal" },
    })
    await registry.saveSettings({
      pluginId: "teams-chats",
      scope: "project",
      projectPath: projectDir,
      values: { exportFolder: teamsExportDir, selfName: "Jan Jansen", digestMaxMessages: 2, dataClass: "internal" },
    })
    await registry.saveSettings({
      pluginId: "ai-chats-importer",
      scope: "project",
      projectPath: projectDir,
      values: { exportFolder: aiExportDir, minTurns: 1, dataClass: "internal" },
    })

    const runner = new PluginRunner(registry, noopBridge)
    const automation = createWorkerAutomation({
      getRegistry: async () => registry,
      getRunner: async () => runner,
      debounceMsOverride: 20,
    })
    await automation.refreshFromRegistry()

    // Reject a cyclic trigger (setting teams-people to run after teams-chats when teams-chats already runs after teams-people).
    await expect(
      automation.setTrigger("plugin:teams-people", { afterActivities: ["plugin:teams-chats"] }),
    ).rejects.toThrow(/loop/i)

    // Run teams-people manually -> updates Sara Lind's person page AND emits activity.completed -> triggers teams-chats!
    const peopleRes = await runner.run({
      pluginId: "teams-people",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(peopleRes.state).toBe("done")
    const saraContent = await fs.readFile(path.join(projectDir, "wiki/people/sara-lind.md"), "utf8")
    expect(saraContent).toContain("<!-- teams-people:profile:start -->")
    expect(saraContent).toContain("Principal Architect")

    automation.engine.emit({
      type: "activity.completed",
      projectPath: projectDir,
      activity: "plugin:teams-people",
      author: "plugin:teams-people",
      visitedActivities: ["plugin:teams-people"],
    })

    // Wait for teams-chats to run automatically via afterActivities!
    const deadline = Date.now() + 8_000
    let chatFiles: string[] = []
    while (Date.now() < deadline) {
      const monthDir = path.join(projectDir, "raw/sources/teams/2026-11")
      chatFiles = await fs.readdir(monthDir).catch(() => [])
      if (chatFiles.length > 0) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(chatFiles.some((f) => f.includes("chat-with-sara-lind"))).toBe(true)
    const digestExists = await fs
      .stat(path.join(projectDir, "raw/sources/teams/teams-digest-2026-w48.md"))
      .then(() => true)
      .catch(() => false)
    expect(digestExists).toBe(true)

    // Also verify ai-chats-importer writes dated AI chat source Markdown.
    const aiRes = await runner.run({
      pluginId: "ai-chats-importer",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(aiRes.state).toBe("done")
    const aiFiles = await fs.readdir(path.join(projectDir, "raw/sources/ai-chats"))
    expect(aiFiles.some((f) => f.includes("streaming-signal-generator"))).toBe(true)

    automation.engine.dispose()
  }, 20_000)
})
