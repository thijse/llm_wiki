import { AsyncLocalStorage } from "node:async_hooks"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { applyRunOp, createRunStops, type RunRecord } from "@/lib/runs"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { installWorkflowPorts } from "@/ports"
import { PluginRegistry } from "./plugin-registry"
import { PluginRunner, type HostBridge } from "./plugin-runner"
import { createWorkerPorts } from "./ports"
import { createReviewService } from "./review-service"

const REPO_ROOT = path.resolve(__dirname, "../..")
const CSHARP_PLUGIN_DIR = path.join(REPO_ROOT, "examples/plugins/outlook-mail-csharp")
const CSHARP_EXE = path.join(CSHARP_PLUGIN_DIR, "bin", process.platform === "win32" ? "LlmWiki.OutlookConnector.exe" : "LlmWiki.OutlookConnector")

const recordedAuthors: Array<string | undefined> = []

vi.mock("@/commands/host", () => ({
  invoke: async () => 0,
  loadStore: async () => ({ get: async () => ({}) }),
}))

vi.mock("@/lib/ingest-queue", () => ({
  enqueueInactiveProjectBatch: async () => ["t1"],
  getQueue: () => [],
  getQueueProjectId: () => "proj-cs",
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
  listDirectory: async () => [],
  readFile: async (filePath: string) => fs.readFile(filePath, "utf8"),
  writeFile: async (filePath: string, content: string) => {
    recordedAuthors.push(currentWriteAuthor()?.author)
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

describe("Phase 10 C# Outlook Mail Connector plugin", () => {
  let dotnetAvailable = false
  let tempRoot = ""
  let pluginRoot = ""
  let projectDir = ""

  beforeAll(async () => {
    // The manifests start bin/LlmWiki.OutlookConnector.exe and the connector needs Outlook, so it runs only on Windows.
    if (process.platform !== "win32") return
    const exists = await fs.access(CSHARP_EXE).then(() => true).catch(() => false)
    if (exists) {
      dotnetAvailable = true
      return
    }
    try {
      execFileSync(
        "dotnet",
        [
          "publish",
          path.join(REPO_ROOT, "plugins-dotnet/LlmWiki.OutlookConnector/LlmWiki.OutlookConnector.csproj"),
          "-c",
          "Release",
          "-o",
          path.join(CSHARP_PLUGIN_DIR, "bin"),
          "-p:PublishReadyToRun=false",
          "--nologo",
        ],
        { cwd: REPO_ROOT, stdio: "pipe" },
      )
      dotnetAvailable = true
    } catch {
      dotnetAvailable = false
    }
  }, 60_000)

  beforeEach(async () => {
    recordedAuthors.length = 0
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-p10-"))
    pluginRoot = path.join(tempRoot, "plugins")
    projectDir = path.join(tempRoot, "project")
    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/project.json"),
      JSON.stringify({ id: "proj-cs", createdAt: 1 }),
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
      reviewSvc,
      (op) => {
        runsList = applyRunOp(runsList, op).runs
      },
      createRunStops(),
    )
    worker.setSettings({
      project: { id: "proj-cs", name: "CS", path: projectDir },
      llmConfig: {
        provider: "openai",
        apiKey: "",
        model: "",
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

  it("installs and runs the compiled C# Outlook connector over JSON-RPC stdio, writing monthly threads, digests, and checkpoints", async () => {
    if (!dotnetAvailable) return

    const registry = new PluginRegistry(pluginRoot)
    const hostBridge: HostBridge = {
      assignJob: async () => {},
      releaseJob: async () => {},
      getCredential: async () => null,
    }
    const runner = new PluginRunner(registry, hostBridge)

    const installed = await registry.installFromFolder(CSHARP_PLUGIN_DIR)
    expect(installed.manifest.id).toBe("outlook-mail")
    expect(installed.manifest.panels ?? []).toHaveLength(0)

    const fixtureMessages = [
      {
        entryId: "e-1",
        internetMessageId: "<e1@example.org>",
        conversationId: "conv-roadmap",
        subject: "Q4 Roadmap Alignment",
        senderName: "Jan Jansen",
        senderEmail: "jan@example.org",
        recipients: ["Sara Lind"],
        receivedUtc: "2026-12-20T10:00:00Z",
        folderName: "Inbox",
        bodyText: "Here are the roadmap milestones.\n\n-----Original Message-----\nOld quote",
      },
      {
        entryId: "e-2",
        internetMessageId: "<e2@example.org>",
        conversationId: "conv-news",
        subject: "Engineering Weekly Digest",
        senderName: "Team Updates",
        senderEmail: "updates@example.org",
        recipients: [],
        receivedUtc: "2026-12-21T08:00:00Z",
        folderName: "Inbox",
        bodyText: "Weekly engineering summary.",
      },
    ]

    const run1 = await runner.run({
      pluginId: "outlook-mail",
      projectPath: projectDir,
      input: { fixtureMessages },
      overrides: { syncOverlapDays: 0 },
    })
    expect(run1.state).toBe("done")
    expect(run1.stats?.messagesRead).toBe(2)
    expect(run1.stats?.sourcesAccepted).toBe(2)
    expect(recordedAuthors.some((a) => a === "plugin:outlook-mail")).toBe(true)

    const digestFiles = await fs.readdir(path.join(projectDir, "raw/sources/mail/digests"))
    expect(digestFiles.some((f) => f.startsWith("mail-digest-2026-w"))).toBe(true)

    const decFiles = await fs.readdir(path.join(projectDir, "raw/sources/mail/2026-12"))
    expect(decFiles).toHaveLength(1)
    const threadContent = await fs.readFile(
      path.join(projectDir, "raw/sources/mail/2026-12", decFiles[0]),
      "utf8",
    )
    expect(threadContent).toContain("Here are the roadmap milestones.")
    expect(threadContent).not.toContain("Old quote")

    // Second run with the same messages respects the saved checkpoint cursor (0 new messages).
    const run2 = await runner.run({
      pluginId: "outlook-mail",
      projectPath: projectDir,
      input: { fixtureMessages },
      overrides: { syncOverlapDays: 0 },
    })
    expect(run2.state).toBe("done")
    expect(run2.stats?.messagesRead).toBe(0)
    expect(run2.summary).toContain("No new Outlook messages")
  }, 30_000)

  it("installs and runs outlook-meetings-csharp and outlook-people-csharp over JSON-RPC stdio", async () => {
    if (!dotnetAvailable) return

    const meetingsDir = path.join(REPO_ROOT, "examples/plugins/outlook-meetings-csharp")
    const peopleDir = path.join(REPO_ROOT, "examples/plugins/outlook-people-csharp")
    for (const dir of [meetingsDir, peopleDir]) {
      const binDir = path.join(dir, "bin")
      const exePath = path.join(binDir, path.basename(CSHARP_EXE))
      const exists = await fs.access(exePath).then(() => true).catch(() => false)
      if (!exists) {
        await fs.mkdir(binDir, { recursive: true })
        await fs.cp(path.join(CSHARP_PLUGIN_DIR, "bin"), binDir, { recursive: true })
      }
    }

    const registry = new PluginRegistry(pluginRoot)
    const hostBridge: HostBridge = {
      assignJob: async () => {},
      releaseJob: async () => {},
      getCredential: async () => null,
    }
    const runner = new PluginRunner(registry, hostBridge)

    await registry.installFromFolder(meetingsDir)
    await registry.installFromFolder(peopleDir)
    await registry.saveSettings({
      pluginId: "outlook-people",
      scope: "global",
      values: { updatePersonPages: true },
    })

    await fs.mkdir(path.join(projectDir, "wiki/people"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, "wiki/people/sara-lind.md"),
      "---\ntitle: Sara Lind\n---\n\n# Sara Lind\n",
      "utf8",
    )

    const meetingsRun = await runner.run({
      pluginId: "outlook-meetings",
      projectPath: projectDir,
      input: {
        fixtureMeetings: [
          {
            entryId: "mtg-1",
            subject: "Architecture Weekly",
            organizerName: "Sara Lind",
            attendees: ["Sara Lind", "Jan Jansen"],
            startUtc: "2026-12-22T09:00:00Z",
            endUtc: "2026-12-22T10:00:00Z",
            location: "Room A",
            isRecurring: true,
            recurrenceId: "rec-arch",
            bodyText: "Agenda: review API contracts.",
          },
        ],
      },
    })
    expect(meetingsRun.state).toBe("done")
    expect(meetingsRun.stats?.meetingsRead).toBe(1)
    expect(meetingsRun.stats?.sourcesAccepted).toBe(1)

    const peopleRun = await runner.run({
      pluginId: "outlook-people",
      projectPath: projectDir,
      input: {
        fixturePeople: [
          {
            displayName: "Sara Lind",
            email: "sara@example.org",
            jobTitle: "Chief Architect",
            department: "Platform",
            officeLocation: "Building A",
            managerName: "Elena Rostova",
            directReports: ["Jan Jansen"],
          },
        ],
      },
    })
    expect(peopleRun.state).toBe("done")
    expect(peopleRun.stats?.profiles).toBe(1)
    expect(peopleRun.stats?.sourcesAccepted).toBe(1)

    const personSrc = await fs.readFile(
      path.join(projectDir, "raw/sources/outlook/outlook-people-directory.md"),
      "utf8",
    )
    expect(personSrc).toContain("Chief Architect")
  }, 30_000)
})
