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
const OVERVIEW_BUILDER_DIR = path.join(REPO_ROOT, "examples/plugins/overview-builder-node")

const mockStreamChat = vi.hoisted(() => vi.fn())
const writes = vi.hoisted(() => [] as Array<{ path: string; author?: string; activity?: string; reason?: string }>)
const currentAuthor = vi.hoisted(() => ({ get: (): WriteAuthor | undefined => undefined }))

vi.mock("@/lib/llm-client", () => ({ streamChat: mockStreamChat }))

vi.mock("@/commands/host", () => ({
  invoke: vi.fn(async () => 0),
  loadStore: async () => ({ get: async () => ({}) }),
}))

const recentFor = vi.hoisted(() => ({ calls: [] as Array<{ file: string; reader: string }> }))
vi.mock("@/commands/change-records", () => ({
  getChangeRecords: async () => [],
  getRecentChanges: async (_project: string, file: string, reader: string) => {
    recentFor.calls.push({ file, reader })
    return file.endsWith("projects/alpha.md")
      ? { records: [{ time: "2026-12-01T10:00:00Z", author: "user", action: "update", reason: "Fixed the status", activity: undefined }], note: "x" }
      : { records: [], note: "" }
  },
}))

vi.mock("@/commands/fs", () => {
  const exists = async (p: string) => {
    try {
      await fs.access(p)
      return true
    } catch {
      return false
    }
  }
  const write = async (filePath: string, content: string) => {
    const who = currentAuthor.get()
    writes.push({ path: filePath.replace(/\\/g, "/"), author: who?.author, activity: who?.activity, reason: who?.reason })
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  }
  return {
    createDirectory: async (dir: string) => {
      await fs.mkdir(dir, { recursive: true })
    },
    fileExists: exists,
    listDirectory: async (dir: string) => {
      const walk = async (current: string): Promise<Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>> => {
        const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
        const out = []
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue
          const full = path.join(current, entry.name).replace(/\\/g, "/")
          out.push(entry.isDirectory()
            ? { name: entry.name, path: full, is_dir: true, children: await walk(full) }
            : { name: entry.name, path: full, is_dir: false })
        }
        return out
      }
      return walk(dir)
    },
    readFile: async (filePath: string) => fs.readFile(filePath, "utf8"),
    writeFile: write,
    writeFileAtomic: async (filePath: string, content: string) => {
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, content, "utf8")
    },
    deleteFile: async (filePath: string) => {
      await fs.rm(filePath, { force: true })
    },
  }
})

const DEFINITIONS = `// Test definitions
{
  "version": 1,
  "overviews": [
    { "id": "projects", "title": "All projects", "select": { "types": ["project"] }, "columns": ["status"], "summary": true, "priority": 80 },
    { "id": "broken" }
  ]
}
`

describe("overview builder plugin", () => {
  let tempRoot = ""
  let projectDir = ""
  let registry: PluginRegistry
  let runner: PluginRunner
  let addedReviews: NewReviewItem[] = []

  const writePage = (rel: string, text: string) =>
    fs.mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true })
      .then(() => fs.writeFile(path.join(projectDir, rel), text, "utf8"))
  const readPage = (rel: string) => fs.readFile(path.join(projectDir, rel), "utf8")
  const run = (trigger = "after ingest") => runner.run({ pluginId: "overview-builder", projectPath: projectDir, trigger })

  beforeEach(async () => {
    writes.length = 0
    addedReviews = []
    mockStreamChat.mockReset()
    mockStreamChat.mockImplementation(async (_cfg, _msgs, cb) => {
      cb.onToken("```\n# Heading\nTwo projects: [[projects/alpha]] is open.\n```")
      cb.onDone()
    })

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-ov-"))
    projectDir = path.join(tempRoot, "project").replace(/\\/g, "/")
    await writePage(".llm-wiki/project.json", JSON.stringify({ id: "proj-ov", createdAt: 1 }))
    await writePage(".llm-wiki/overviews.json", DEFINITIONS)
    await writePage("wiki/index.md", "# Wiki Index\n\n## Concepts\n- [[x]]\n\n## Recently Updated\n- [[x]]\n")
    await writePage("wiki/overview.md", "---\ntype: overview\n---\n# Overview\n\nAbout this wiki.\n")
    await writePage("wiki/projects/alpha.md", "---\ntype: project\ntitle: Alpha\nstatus: open\n---\n# Alpha\nFirst project.\n")
    await writePage("wiki/projects/beta.md", "---\ntype: project\ntitle: Beta\nstatus: done\ndata_class: restricted\n---\n# Beta\n")
    await writePage("wiki/concepts/x.md", "---\ntype: concept\n---\n# X\n")

    const als = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({ run: (who, fn) => als.run(who, fn), get: () => als.getStore() })
    currentAuthor.get = () => als.getStore()

    let runsList: RunRecord[] = []
    const reviewSvc = createReviewService(() => {})
    const worker = createWorkerPorts(
      () => {},
      {
        apply: async (_pp, ops) => {
          for (const op of ops) if (op.kind === "add") addedReviews.push(...op.items)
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
      project: { id: "proj-ov", name: "OV", path: projectDir },
      llmConfig: { provider: "ollama", apiKey: "", model: "m", ollamaUrl: "http://localhost:11434", customEndpoint: "", maxContextSize: 100_000 },
      providerConfigs: {},
      taskModelRouting: { chatPresetId: null, ingestPresetId: null },
      projectLlmOverride: { enabled: false, presetId: null, model: "" },
      customLlmPresets: [],
      embeddingConfig: { enabled: false, endpoint: "", apiKey: "", model: "", maxChunkChars: 1000, overlapChunkChars: 100, concurrency: 1, batchSize: 8 },
      multimodalConfig: { enabled: false, useMainLlm: true, provider: "openai", apiKey: "", model: "", ollamaUrl: "", customEndpoint: "", concurrency: 1 },
      mineruConfig: {
        enabled: false, backend: "local", localEndpoint: "", localToken: "", localBackend: "pipeline", localEffort: undefined,
        localParseMethod: "auto", localLanguage: "en", localFormulaEnabled: true, localTableEnabled: true,
        localImageAnalysis: false, localServerUrl: "", token: "", modelVersion: "vlm",
      },
      outputLanguage: "auto",
      sourceWatchConfig: normalizeSourceWatchConfig({}),
      proxyConfig: { enabled: false, url: "", bypassLocal: true, acceptInvalidCerts: false },
      searchApiConfig: { provider: "searxng", apiKey: "" },
    })
    installWorkflowPorts(worker.ports)

    registry = new PluginRegistry(path.join(tempRoot, "plugins"))
    const hostBridge: HostBridge = { assignJob: async () => {}, releaseJob: async () => {}, getCredential: async () => null }
    runner = new PluginRunner(registry, hostBridge)
    await registry.installFromFolder(OVERVIEW_BUILDER_DIR)
  })

  afterEach(async () => {
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  })

  it("builds the table and summary, registers the page in the index, and does nothing when nothing changed", async () => {
    const first = await run()
    expect(first.state).toBe("done")
    expect(first.stats?.refreshed).toBe(1)

    const page = await readPage("wiki/overviews/projects.md")
    expect(page).toContain("type: overview")
    expect(page).toContain("data_class: restricted")
    expect(page).toContain("| [[projects/alpha]] | Alpha | open |")
    expect(page).toContain("| [[projects/beta]] | Beta | done |")
    expect(page).not.toContain("concepts/x")
    expect(page).toContain("### Heading\nTwo projects")
    expect(page).not.toContain("```")
    expect(page.indexOf("overview-builder:summary:start")).toBeLessThan(page.indexOf("overview-builder:table:start"))

    const index = await readPage("wiki/index.md")
    expect(index.indexOf("[[overviews/projects]] — All projects")).toBeLessThan(index.indexOf("## Concepts"))
    expect(await readPage("wiki/overview.md")).toContain("[[overviews/projects]]")

    const authors = writes.filter((w) => !w.path.includes("/.llm-wiki/")).map((w) => `${w.author}|${w.activity ?? ""}`)
    expect(authors).toContain("plugin:overview-builder|")
    expect(authors).toContain("maintenance:index-entries|index-entries")

    writes.length = 0
    const calls = mockStreamChat.mock.calls.length
    const second = await run()
    expect(second.stats?.upToDate).toBe(1)
    expect(second.stats?.refreshed).toBe(0)
    expect(mockStreamChat.mock.calls.length).toBe(calls)
    expect(writes.filter((w) => w.path.includes("/wiki/"))).toHaveLength(0)
  })

  it("refreshes when a new page matches the rule, and keeps the user's own text on the page", async () => {
    await run()
    const page = await readPage("wiki/overviews/projects.md")
    await writePage("wiki/overviews/projects.md", page.replace("# All projects\n", "# All projects\n\nMy own note.\n"))
    await writePage("wiki/projects/gamma.md", "---\ntype: project\ntitle: Gamma\nstatus: new\n---\n# Gamma\n")

    const again = await run()
    expect(again.stats?.refreshed).toBe(1)
    const next = await readPage("wiki/overviews/projects.md")
    expect(next).toContain("| [[projects/gamma]] | Gamma | new |")
    expect(next).toContain("My own note.")
  })

  it("keeps the last good table when the summary fails, waits before retrying, and retries at once when started by hand", async () => {
    mockStreamChat.mockImplementation(async () => {
      throw new Error("model offline")
    })
    const first = await run()
    expect(first.stats?.failed).toBe(1)
    expect(await readPage("wiki/overviews/projects.md")).toContain("[[projects/alpha]]")

    const calls = mockStreamChat.mock.calls.length
    await run()
    expect(mockStreamChat.mock.calls.length).toBe(calls)

    await run("manual")
    expect(mockStreamChat.mock.calls.length).toBe(calls + 1)
  })

  it("removes its index entries when the overview is no longer defined, and keeps the page", async () => {
    await run()
    await writePage(".llm-wiki/overviews.json", '{ "version": 1, "overviews": [] }')
    const res = await run()
    expect(res.stats?.overviews).toBe(0)
    expect(await readPage("wiki/index.md")).not.toContain("overviews/projects")
    expect(await readPage("wiki/overviews/projects.md")).toContain("[[projects/alpha]]")
  })

  it("leaves a page alone that the user made at the overview's path", async () => {
    await writePage("wiki/overviews/projects.md", "# My projects\n\nHand written.\n")
    const res = await run()
    expect(res.stats?.failed).toBe(1)
    expect(await readPage("wiki/overviews/projects.md")).toBe("# My projects\n\nHand written.\n")
    expect(await readPage("wiki/index.md")).not.toContain("overviews/projects")
  })

  it("writes the table without a summary when the data policy forbids sending the pages, and does not retry", async () => {
    mockStreamChat.mockImplementation(async () => {
      throw new Error('Refused to send "restricted" data to model provider "openai" (not allowed by project data policy)')
    })
    const res = await run()
    expect(res.stats?.failed).toBe(0)
    expect(res.stats?.refreshed).toBe(1)
    const page = await readPage("wiki/overviews/projects.md")
    expect(page).toContain("[[projects/alpha]]")
    expect(page).not.toContain("## Summary")
    const calls = mockStreamChat.mock.calls.length
    await run()
    expect(mockStreamChat.mock.calls.length).toBe(calls)
  })

  it("previews without writing pages, the index or its state", async () => {
    const res = await runner.run({ pluginId: "overview-builder", projectPath: projectDir, command: "preview" })
    expect(res.state).toBe("done")
    expect(res.stats?.refreshed).toBe(1)
    expect(writes.filter((w) => w.path.includes("/wiki/"))).toHaveLength(0)
    await expect(fs.access(path.join(projectDir, ".llm-wiki/index-entries.json"))).rejects.toThrow()
    const after = await run()
    expect(after.stats?.refreshed).toBe(1)
  })

  it("gives plugins other authors' recent changes with each page they read, and why the run started", async () => {
    const dir = path.join(tempRoot, "reader-plugin")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({
      manifestVersion: 1, id: "reader", name: "Reader", version: "0.1.0", protocolVersion: 1, kinds: ["tool"],
      runtime: { kind: "node", entry: "worker.mjs" }, capabilities: ["wiki.read"],
      commands: [{ id: "run", title: "Run" }],
    }), "utf8")
    // A plugin without the SDK: answers initialize and run.start, reads one page, reports what it got.
    await fs.writeFile(path.join(dir, "worker.mjs"), `
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
let next = 100
const pending = new Map()
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n")
const request = (method, params) => new Promise((resolve) => { const id = next++; pending.set(id, resolve); send({ id, method, params }) })
rl.on("line", async (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return }
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, ready: true } })
  if (msg.method === "run.start") {
    send({ id: msg.id, result: { accepted: true } })
    const page = await request("wiki.read", { path: "wiki/projects/alpha.md" })
    const r = page.recentChanges[0]
    await request("run.finish", { summary: [msg.params.trigger, r.author, r.reason].join("|"), stats: { seen: page.recentChanges.length } })
  }
  if (msg.method === "shutdown") process.exit(0)
})
`, "utf8")
    await registry.installFromFolder(dir)
    recentFor.calls = []
    const res = await runner.run({ pluginId: "reader", projectPath: projectDir, trigger: "manual" })
    expect(res.summary).toBe("manual|user|Fixed the status")
    expect(res.stats?.seen).toBe(1)
    expect(recentFor.calls).toEqual([{ file: `${projectDir}/wiki/projects/alpha.md`, reader: "plugin:reader" }])
  })

  it("refuses index.register to a plugin that did not ask for it", async () => {
    const copy = path.join(tempRoot, "no-index-plugin")
    await fs.cp(OVERVIEW_BUILDER_DIR, copy, { recursive: true, filter: (p) => !p.includes(`${path.sep}src`) })
    const manifestPath = path.join(copy, "plugin.json")
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { id: string; capabilities: string[] }
    manifest.id = "overview-builder-no-index"
    manifest.capabilities = manifest.capabilities.filter((c) => c !== "index.register")
    await fs.writeFile(manifestPath, JSON.stringify(manifest), "utf8")
    await registry.installFromFolder(copy)
    const res = await runner.run({ pluginId: "overview-builder-no-index", projectPath: projectDir }).catch((err: unknown) => err)
    const text = res instanceof Error ? res.message : JSON.stringify(res)
    expect(text).toMatch(/index\.register/)
    expect(await readPage("wiki/index.md")).not.toContain("overviews/projects")
  })

  it("only proposes changes in propose mode, and does not propose the same page twice", async () => {
    await registry.saveSettings({ pluginId: "overview-builder", scope: "project", projectPath: projectDir, values: { publication: "propose" } })
    await run()
    expect(addedReviews.filter((r) => r.type === "suggestion")).toHaveLength(1)
    expect(await fs.access(path.join(projectDir, "wiki/overviews/projects.md")).then(() => true, () => false)).toBe(false)
    await run()
    expect(addedReviews.filter((r) => r.type === "suggestion")).toHaveLength(1)
  })
})
