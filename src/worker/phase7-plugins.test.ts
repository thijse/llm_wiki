import { AsyncLocalStorage } from "node:async_hooks"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import type { NewReviewItem } from "@/lib/review-items"
import { applyRunOp, createRunStops, type RunRecord } from "@/lib/runs"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { installWorkflowPorts } from "@/ports"
import { PluginRegistry } from "./plugin-registry"
import { PluginRunner, type HostBridge } from "./plugin-runner"
import { createWorkerPorts } from "./ports"
import { createReviewService } from "./review-service"

const REPO_ROOT = path.resolve(__dirname, "../..")
const SEMANTIC_LINKER_DIR = path.join(REPO_ROOT, "examples/plugins/semantic-linker-node")
const FOLDER_IMPORTER_DIR = path.join(REPO_ROOT, "examples/plugins/folder-importer-node")

const mockStreamChat = vi.hoisted(() => vi.fn())
const mockInvoke = vi.hoisted(() => vi.fn())
const mockEnqueueInactive = vi.hoisted(() => vi.fn(async () => ["t1"]))

vi.mock("@/lib/llm-client", () => ({
  streamChat: mockStreamChat,
}))

vi.mock("@/commands/host", () => ({
  invoke: mockInvoke,
  loadStore: async () => ({ get: async () => ({}) }),
}))

vi.mock("@/commands/change-records", () => ({
  getChangeRecords: async () => [],
  getRecentChanges: async () => ({ records: [], note: "" }),
}))

vi.mock("@/lib/ingest-queue", () => ({
  enqueueInactiveProjectBatch: mockEnqueueInactive,
  getQueue: () => [],
  getQueueProjectId: () => "proj-p7",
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

describe("Phase 7 semantic-linker and folder-importer plugins", () => {
  let tempRoot = ""
  let pluginRoot = ""
  let projectDir = ""
  let inboxDir = ""
  let addedReviews: NewReviewItem[] = []

  beforeEach(async () => {
    addedReviews = []
    mockStreamChat.mockReset()
    mockInvoke.mockReset()
    mockEnqueueInactive.mockClear()

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-p7-"))
    pluginRoot = path.join(tempRoot, "plugins")
    projectDir = path.join(tempRoot, "project")
    inboxDir = path.join(tempRoot, "inbox")

    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/project.json"),
      JSON.stringify({ id: "proj-p7", createdAt: 1 }),
      "utf8",
    )
    await fs.mkdir(path.join(projectDir, "wiki/concepts"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, "wiki/concepts/latency.md"),
      '---\ntype: concept\ntitle: "Low Latency Streaming"\n---\n\n# Low Latency Streaming\n\nStreaming chunks keeps feedback responsive.\n',
      "utf8",
    )
    await fs.writeFile(
      path.join(projectDir, "wiki/concepts/buffering.md"),
      '---\ntype: concept\ntitle: "Adaptive Buffering"\n---\n\n# Adaptive Buffering\n\nBuffers smooth bursty network traffic.\n',
      "utf8",
    )

    const als = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({
      run: (who, fn) => als.run(who, fn),
      get: () => als.getStore(),
    })

    let runsList: RunRecord[] = []
    const publish = () => {}
    const reviewSvc = createReviewService(publish)
    const worker = createWorkerPorts(
      publish,
      {
        apply: async (_pp, ops) => {
          for (const op of ops) {
            if (op.kind === "add") addedReviews.push(...op.items)
          }
          return { items: [], notFound: [] }
        },
        list: () => reviewSvc.list(projectDir),
      },
      (op) => {
        runsList = applyRunOp(runsList, op).runs
      },
      createRunStops(),
    )
    worker.setSettings({
      project: { id: "proj-p7", name: "P7", path: projectDir },
      llmConfig: {
        provider: "openai",
        apiKey: "sk-test",
        model: "gpt-light",
        ollamaUrl: "",
        customEndpoint: "",
        maxContextSize: 100_000,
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
      searchApiConfig: {
        provider: "searxng",
        apiKey: "",
      },
    })
    installWorkflowPorts(worker.ports)
  })

  afterEach(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("runs semantic-linker (proposing connections) and folder-importer (submitting sources withunchanged skip & holdbacks)", async () => {
    const registry = new PluginRegistry(pluginRoot)
    const hostBridge: HostBridge = {
      assignJob: async () => {},
      releaseJob: async () => {},
      getCredential: async () => null,
    }
    const runner = new PluginRunner(registry, hostBridge)

    await registry.installFromFolder(SEMANTIC_LINKER_DIR)
    await registry.installFromFolder(FOLDER_IMPORTER_DIR)

    // 1. Semantic linker uses wiki.search(method="bm25") + models.generate + changes.submit(mode="propose").
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "search_project") {
        return {
          mode: "bm25",
          results: [
            {
              path: "wiki/concepts/latency.md",
              title: "Low Latency Streaming",
              snippet: "Streaming chunks",
              score: 10,
            },
            {
              path: "wiki/concepts/buffering.md",
              title: "Adaptive Buffering",
              snippet: "Buffers smooth bursty traffic",
              score: 8,
            },
          ],
        }
      }
      return 0
    })

    mockStreamChat.mockImplementation(async (_cfg, _msgs, cb) => {
      cb.onToken(
        '{"accepted":[{"target":"wiki/concepts/latency.md","relation":"contrasts","why":"Buffering trades latency for smoothness"}],"rejected":[]}',
      )
      cb.onDone()
    })

    const linkerRes = await runner.run({
      pluginId: "semantic-linker",
      projectPath: projectDir,
    })
    expect(linkerRes.state).toBe("done")
    expect(linkerRes.stats?.links).toBeGreaterThanOrEqual(1)
    expect(addedReviews.some((r) => r.type === "suggestion")).toBe(true)

    // Second run of semantic-linker skips unchanged pages (0 model calls).
    const callsBeforeSecond = mockStreamChat.mock.calls.length
    const linkerRes2 = await runner.run({
      pluginId: "semantic-linker",
      projectPath: projectDir,
    })
    expect(linkerRes2.state).toBe("done")
    expect(mockStreamChat.mock.calls.length).toBe(callsBeforeSecond)

    // 2. Folder importer imports 6 files, skips unchanged on second run, and holds back >10% deletions.
    await fs.mkdir(inboxDir, { recursive: true })
    for (let i = 1; i <= 6; i += 1) {
      await fs.writeFile(
        path.join(inboxDir, `2026-11-0${i}-note-${i}.md`),
        `Note ${i} content.`,
        "utf8",
      )
    }
    await registry.saveSettings({
      pluginId: "folder-importer",
      scope: "project",
      projectPath: projectDir,
      values: {
        sourceFolder: inboxDir,
        extensions: ".md",
        dataClass: "internal",
        confirmLargeDelete: false,
      },
    })

    const imp1 = await runner.run({
      pluginId: "folder-importer",
      projectPath: projectDir,
    })
    expect(imp1.stats).toMatchObject({ accepted: 6, unchanged: 0, held: 0 })

    const imp2 = await runner.run({
      pluginId: "folder-importer",
      projectPath: projectDir,
    })
    expect(imp2.stats).toMatchObject({ accepted: 0, unchanged: 6, held: 0 })

    // Remove 2 of 6 files (>10%) -> held back!
    await fs.rm(path.join(inboxDir, "2026-11-05-note-5.md"))
    await fs.rm(path.join(inboxDir, "2026-11-06-note-6.md"))
    const imp3 = await runner.run({
      pluginId: "folder-importer",
      projectPath: projectDir,
    })
    expect(imp3.stats).toMatchObject({ accepted: 0, unchanged: 4, held: 2 })
  }, 30_000)
})
