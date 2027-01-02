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
const mockGenerate = vi.hoisted(() => vi.fn())

vi.mock("@/lib/platform-services", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform-services")>("@/lib/platform-services")
  return { ...actual, generateWithModelRole: mockGenerate }
})

vi.mock("@/commands/host", () => ({
  invoke: vi.fn(),
  loadStore: async () => ({ get: async () => ({}) }),
}))

vi.mock("@/commands/change-records", () => ({
  getChangeRecords: async () => [],
  getRecentChanges: async () => ({ records: [], note: "" }),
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
  readFileBase64: async (filePath: string) => (await fs.readFile(filePath)).toString("base64"),
  writeFile: async (filePath: string, content: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, "utf8")
  },
  writeFileBase64: async (filePath: string, base64: string) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, Buffer.from(base64, "base64"))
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

    await fs.mkdir(path.join(teamsExportDir, "photos"), { recursive: true })
    await fs.writeFile(
      path.join(teamsExportDir, "photos/sara-lind.jpg"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    )
    await fs.writeFile(
      path.join(teamsExportDir, "people.json"),
      JSON.stringify([
        {
          id: "u1",
          displayName: "Lind, Sara",
          mail: "sara@example.org",
          jobTitle: "Principal Architect",
          department: "Systems",
          managerEmail: "jan@example.org",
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
    vi.unstubAllEnvs()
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

    // Run teams-people manually -> copies Sara Lind's photo, places header card right beneath # Sara Lind,
    // AND emits activity.completed -> triggers teams-chats!
    const peopleRes = await runner.run({
      pluginId: "teams-people",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(peopleRes.state).toBe("done")
    expect(peopleRes.stats?.photosWritten).toBe(1)
    const copiedPhoto = await fs.readFile(path.join(projectDir, "wiki/media/people/sara-lind.jpg"))
    expect(copiedPhoto.equals(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBe(true)

    const saraContent = await fs.readFile(path.join(projectDir, "wiki/people/sara-lind.md"), "utf8")
    const h1Idx = saraContent.indexOf("# Sara Lind")
    const cardIdx = saraContent.indexOf("<!-- teams-people:profile:start -->")
    const bodyIdx = saraContent.indexOf("Platform architect.")
    expect(h1Idx).toBeGreaterThanOrEqual(0)
    expect(cardIdx).toBeGreaterThan(h1Idx)
    expect(bodyIdx).toBeGreaterThan(cardIdx)
    expect(saraContent).toContain("![Photo of Sara Lind](../media/people/sara-lind.jpg)")
    expect(saraContent).toContain("Principal Architect")
    expect(saraContent).toContain("reports to Jan Jansen")

    automation.engine.emit({
      type: "activity.completed",
      projectPath: projectDir,
      activity: "plugin:teams-people",
      author: "plugin:teams-people",
      visitedActivities: ["plugin:teams-people"],
    })

    // Wait for teams-chats to run automatically via afterActivities. The chained run starts a Node process,
    // which can take several seconds when the whole test suite runs at once.
    // The run writes the chat files and the digest one after the other, so wait for both.
    const deadline = Date.now() + 20_000
    const digestPath = path.join(projectDir, "raw/sources/teams/teams-digest-2026-w48.md")
    let chatFiles: string[] = []
    let digestExists = false
    while (Date.now() < deadline) {
      chatFiles = await fs.readdir(path.join(projectDir, "raw/sources/teams/2026-11")).catch(() => [])
      digestExists = await fs.stat(digestPath).then(() => true).catch(() => false)
      if (digestExists && chatFiles.some((f) => f.includes("chat-with-sara-lind"))) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(chatFiles.some((f) => f.includes("chat-with-sara-lind"))).toBe(true)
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
  }, 40_000)

  it("reports clean setup guidance instead of crashing when connectors run unconfigured, and syncs live via msteams-mcp stdio", async () => {
    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const runner = new PluginRunner(registry, noopBridge)

    // 1. Unconfigured export-folder mode in teams-chats, folder-importer, and ai-chats-importer:
    //    finishes cleanly via run.finish(needsAttention) instead of "exited without calling run.finish (code 1)".
    await registry.saveSettings({
      pluginId: "teams-chats",
      scope: "project",
      projectPath: projectDir,
      values: { sourceMode: "export-folder", exportFolder: "" },
    })
    const unconfTeams = await runner.run({
      pluginId: "teams-chats",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(unconfTeams.state).toBe("done")
    expect(unconfTeams.summary).toBe("Waiting for setup")
    expect(unconfTeams.needsAttention).toMatch(/Teams export folder/i)

    const unconfFolder = await runner.run({
      pluginId: "folder-importer",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(unconfFolder.state).toBe("done")
    expect(unconfFolder.needsAttention).toMatch(/Folder Source Importer/i)

    const unconfAi = await runner.run({
      pluginId: "ai-chats-importer",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(unconfAi.state).toBe("done")
    expect(unconfAi.needsAttention).toMatch(/AI Chat Exports Connector/i)

    // 2. Live read-only msteams-mcp stdio mode (with empty exportFolder!):
    const fakeMcpScript = path.join(tempRoot, "fake-msteams-mcp.mjs")
    const photoBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")
    await fs.writeFile(
      fakeMcpScript,
      `
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (typeof msg.id !== "number") return
  if (msg.method === "initialize") {
    reply(msg.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-teams", version: "1.0" } })
  } else if (msg.method === "tools/list") {
    reply(msg.id, {
      tools: [
        { name: "teams_status" },
        { name: "teams_list_chats" },
        { name: "teams_get_chat_messages" },
        { name: "teams_list_people" },
        { name: "teams_get_user_photo" },
      ],
    })
  } else if (msg.method === "tools/call") {
    const tool = msg.params?.name
    if (tool === "teams_status") {
      reply(msg.id, { content: [{ type: "text", text: JSON.stringify({ authenticated: true, user: { displayName: "Jan Jansen" } }) }] })
    } else if (tool === "teams_list_people") {
      reply(msg.id, { content: [{ type: "text", text: JSON.stringify([{ id: "u-sara", displayName: "Sara Lind", mail: "sara@example.org", jobTitle: "Chief Architect" }]) }] })
    } else if (tool === "teams_get_user_photo") {
      reply(msg.id, { content: [{ type: "image", mimeType: "image/png", data: ${JSON.stringify(photoBase64)} }] })
    } else if (tool === "teams_list_chats") {
      reply(msg.id, { content: [{ type: "text", text: JSON.stringify([{ id: "live-chat-1", chatType: "oneOnOne", participants: ["Sara Lind", "Jan Jansen"] }]) }] })
    } else if (tool === "teams_get_chat_messages") {
      const nowIso = new Date().toISOString()
      reply(msg.id, {
        content: [{
          type: "text",
          text: JSON.stringify([
            { id: "lm1", senderName: "Sara Lind", createdDateTime: nowIso, body: "Live MCP sync works!" },
            { id: "lm2", senderName: "Jan Jansen", createdDateTime: nowIso, body: "Awesome, photos and chats both came through." },
            { id: "lm3", senderName: "Sara Lind", createdDateTime: nowIso, body: "Ready for review." },
          ]),
        }],
      })
    }
  }
})
`,
      "utf8",
    )

    await registry.saveSettings({
      pluginId: "teams-people",
      scope: "project",
      projectPath: projectDir,
      values: { sourceMode: "msteams-mcp", exportFolder: "", updatePersonPages: true },
    })
    await registry.saveSettings({
      pluginId: "teams-chats",
      scope: "project",
      projectPath: projectDir,
      values: { sourceMode: "msteams-mcp", exportFolder: "", digestMaxMessages: 2 },
    })

    const mcpPeopleRes = await runner.run({
      pluginId: "teams-people",
      projectPath: projectDir,
      input: { mcpServerScript: fakeMcpScript },
      trigger: "manual",
    })
    expect(mcpPeopleRes.state).toBe("done")
    expect(mcpPeopleRes.stats?.photosWritten).toBe(1)
    const mcpPhotoExists = await fs
      .stat(path.join(projectDir, "wiki/media/people/sara-lind.png"))
      .then(() => true)
      .catch(() => false)
    expect(mcpPhotoExists).toBe(true)

    const mcpChatsRes = await runner.run({
      pluginId: "teams-chats",
      projectPath: projectDir,
      input: { mcpServerScript: fakeMcpScript },
      trigger: "manual",
    })
    expect(mcpChatsRes.state).toBe("done")
    expect(mcpChatsRes.stats?.sourcesAccepted).toBeGreaterThanOrEqual(1)
  }, 25_000)

  it("provides a plain-English hover help explanation for every setting across all bundled plugins", async () => {
    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const plugins = await registry.list()
    expect(plugins.length).toBeGreaterThanOrEqual(11)

    for (const plugin of plugins) {
      const props = plugin.configSchema?.properties ?? {}
      for (const [key, prop] of Object.entries(props)) {
        const helpText = (prop.help ?? "").trim()
        expect(
          helpText,
          `Plugin "${plugin.manifest.id}" setting "${key}" is missing a hover help explanation`,
        ).toBeTruthy()
        expect(helpText.length).toBeGreaterThan(40)
      }

      for (const mf of plugin.manifest.managedFiles ?? []) {
        expect(mf.help?.trim(), `Plugin "${plugin.manifest.id}" managedFile "${mf.id}" missing help`).toBeTruthy()
        expect(mf.defaultHeader.length).toBeGreaterThanOrEqual(3)
      }
    }
  })

  it("lets users edit commented managed JSON files via the plugin registry and applies people-rules.json aliases in teams-people", async () => {
    const store = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({ run: (who, fn) => store.run(who, fn), get: () => store.getStore() })
    const publish = () => {}
    const reviewSvc = createReviewService(publish)
    const worker = createWorkerPorts(publish, reviewSvc, () => {}, createRunStops())
    installWorkflowPorts(worker.ports)

    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const runner = new PluginRunner(registry, noopBridge)

    // Before creation, readManagedFile returns the explanatory // header + default JSON.
    const initial = await registry.readManagedFile("teams-people", "people-rules", projectDir)
    expect(initial.exists).toBe(false)
    expect(initial.text.startsWith("// People Name and Directory Rules")).toBe(true)

    // Save commented JSON with a custom user comment and trailing comma.
    const commentedRules = [
      "// Custom note: map directory nickname S. Lind to Sara Lind's page",
      "{",
      '  "version": 1,',
      '  "rules": [',
      "    // Alias rule for Teams directory entry",
      "    {",
      '      "id": "alias::s. lind::*",',
      '      "kind": "alias",',
      '      "mention": "S. Lind",',
      '      "targetSlug": "sara-lind",',
      '      "source": "user",',
      "    },",
      "  ],",
      "}",
    ].join("\n")

    const saved = await registry.writeManagedFile({
      pluginId: "teams-people",
      fileId: "people-rules",
      projectPath: projectDir,
      text: commentedRules,
    })
    expect(saved.text).toContain("// Custom note: map directory nickname S. Lind")
    expect(saved.text).toContain("// Alias rule for Teams directory entry")

    // Run teams-people with a profile named "S. Lind" and verify it updates wiki/people/sara-lind.md!
    const runRes = await runner.run({
      pluginId: "teams-people",
      projectPath: projectDir,
      input: {
        fixturePeople: [
          {
            id: "u1",
            displayName: "S. Lind",
            mail: "sara@example.org",
            jobTitle: "Distinguished Engineer",
          },
        ],
      },
      trigger: "manual",
    })
    expect(runRes.state).toBe("done")
    expect(runRes.stats?.pagesChanged).toBe(1)
    const saraPage = await fs.readFile(path.join(projectDir, "wiki/people/sara-lind.md"), "utf8")
    expect(saraPage).toContain("Distinguished Engineer")
  })

  it("discovers Git repositories across multiple reposFolders with per-folder includeSubdirs", async () => {
    const portBundle = createWorkerPorts(() => {}, createReviewService(() => {}), () => {}, createRunStops())
    installWorkflowPorts(portBundle.ports)

    const flatRoot = path.join(tempRoot, "git-flat")
    const nestedRoot = path.join(tempRoot, "git-nested")
    await fs.mkdir(path.join(flatRoot, "repo-one", ".git"), { recursive: true })
    await fs.mkdir(path.join(flatRoot, "ignored-deep", "nested-skip", ".git"), { recursive: true })
    await fs.mkdir(path.join(nestedRoot, "team-a", "repo-two", ".git"), { recursive: true })

    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const runner = new PluginRunner(registry, noopBridge)

    await registry.saveSettings({
      pluginId: "git-repo-importer",
      scope: "project",
      projectPath: projectDir,
      values: {
        reposFolders: [
          { path: flatRoot, includeSubdirs: false },
          { path: nestedRoot, includeSubdirs: true },
        ],
      },
    })

    const preview = await runner.run({
      pluginId: "git-repo-importer",
      command: "preview",
      projectPath: projectDir,
      dryRun: true,
      trigger: "manual",
    })
    expect(preview.state).toBe("done")
    expect(preview.stats?.repositories).toBe(2)
    expect(preview.summary).toContain("2 Git repositories")
  })

  it("ships default trigger subscriptions on all bundled plugins and supports per-project and global disablement", async () => {
    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const plugins = await registry.list()
    for (const plugin of plugins) {
      expect(
        (plugin.manifest.subscriptions ?? []).some((s) => s.enabledByDefault),
        `Plugin "${plugin.manifest.id}" should define a default trigger subscription`,
      ).toBe(true)
    }

    const otherProject = path.join(tempRoot, "project-other")
    await fs.mkdir(path.join(otherProject, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(otherProject, ".llm-wiki/project.json"),
      JSON.stringify({ id: "proj-other", createdAt: 1 }),
      "utf8",
    )

    // Disable tag-index for projectDir only; otherProject stays enabled.
    await registry.setEnabled("tag-index", false, { scope: "project", projectPath: projectDir })
    expect(registry.isEnabledForProject("tag-index", projectDir)).toBe(false)
    expect(registry.isEnabledForProject("tag-index", otherProject)).toBe(true)

    const runner = new PluginRunner(registry, noopBridge)
    await expect(
      runner.run({
        pluginId: "tag-index",
        command: "preview",
        projectPath: projectDir,
        dryRun: true,
        trigger: "manual",
      }),
    ).rejects.toThrow(/disabled for this project/i)

    const otherRes = await runner.run({
      pluginId: "tag-index",
      command: "preview",
      projectPath: otherProject,
      dryRun: true,
      trigger: "manual",
    })
    expect(otherRes.state).toBe("done")

    // Re-load from disk to verify disabledProjects persisted in registry.json, then disable globally.
    const reloaded = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await reloaded.ensureLoaded()
    expect(reloaded.isEnabledForProject("tag-index", projectDir)).toBe(false)
    expect(reloaded.isEnabledForProject("tag-index", otherProject)).toBe(true)

    await reloaded.setEnabled("tag-index", false, { scope: "global" })
    expect(reloaded.isEnabledForProject("tag-index", otherProject)).toBe(false)
  })

  it("triages AI chats by the questions only, with the plugin's prompt, and asks only work or personal", async () => {
    mockGenerate.mockReset()
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({ scope: "work", value: "low", knowledge: "Asked about waveform libraries." }),
      role: "light",
      provider: "openai",
      model: "gpt-test",
    })
    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    await registry.saveSettings({
      pluginId: "ai-chats-importer",
      scope: "project",
      projectPath: projectDir,
      values: { exportFolder: aiExportDir, minTurns: 1, useAiTriage: true, dataClass: "internal" },
    })
    const runner = new PluginRunner(registry, noopBridge)
    const res = await runner.run({ pluginId: "ai-chats-importer", projectPath: projectDir, trigger: "manual" })
    expect(res.state).toBe("done")

    const prompt = String(mockGenerate.mock.calls[0]?.[0]?.userPrompt ?? "")
    expect(prompt).toContain("Question: Which lightweight libraries")
    expect(prompt).not.toContain("lumped-parameter state machine")
    const system = String(mockGenerate.mock.calls[0]?.[0]?.systemPrompt ?? "")
    expect(system).toContain("conversations with an AI assistant")
    expect(system).not.toContain('"value"')

    // Scope-only: a work conversation is kept as a file of its own, whatever value the model mentions.
    const ownFile = await fs.readdir(path.join(projectDir, "raw/sources/ai-chats")).catch(() => [])
    expect(ownFile).toHaveLength(1)
    const kept = await fs.readFile(path.join(projectDir, "raw/sources/ai-chats", ownFile[0]), "utf8")
    expect(kept).toContain("**In short:** Asked about waveform libraries.")
  })

  it("runs the connector template: rules, the AI filter with its own prompt, and the AI rewrite", async () => {
    const notesDir = path.join(tempRoot, "notes")
    await fs.mkdir(notesDir, { recursive: true })
    await fs.writeFile(path.join(notesDir, "draft ideas.md"), "Half an idea.", "utf8")
    await fs.writeFile(path.join(notesDir, "2026-11-03 release plan.md"), "Ship on Friday.\n-- \nSam Example\nCompany footer", "utf8")
    await fs.writeFile(path.join(notesDir, "lunch.txt"), "Pizza on Tuesday.", "utf8")

    mockGenerate.mockReset()
    mockGenerate.mockImplementation(async (req: { systemPrompt?: string; userPrompt: string }) => {
      if (req.systemPrompt?.includes("Write a short summary")) {
        return { text: "**Summary:** Release on Friday.", role: "medium", provider: "p", model: "m" }
      }
      const value = req.userPrompt.includes("Pizza") ? "none" : "high"
      return { text: JSON.stringify({ scope: "work", value, knowledge: "A note." }), role: "light", provider: "p", model: "m" }
    })

    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    await registry.saveSettings({
      pluginId: "triage-template",
      scope: "project",
      projectPath: projectDir,
      values: { sourceFolder: notesDir, useAiTriage: true, rewriteWithAi: true, dataClass: "internal" },
    })
    const runner = new PluginRunner(registry, noopBridge)
    const res = await runner.run({ pluginId: "triage-template", projectPath: projectDir, trigger: "manual" })
    expect(res.state).toBe("done")

    // The rules left the draft out before any model call, and removed the signature block.
    const triageCalls = mockGenerate.mock.calls.filter((c) => String(c[0]?.systemPrompt ?? "").includes("You sort notes"))
    expect(triageCalls).toHaveLength(2)
    expect(triageCalls.some((c) => String(c[0].userPrompt).includes("Half an idea"))).toBe(false)

    const files = await fs.readdir(path.join(projectDir, "raw/sources/notes"))
    expect(files).toEqual(["2026-11-03 release plan.md"])
    const saved = await fs.readFile(path.join(projectDir, "raw/sources/notes", files[0]), "utf8")
    expect(saved).toContain("**Summary:** Release on Friday.")
    expect(saved).toContain("Ship on Friday.")
    expect(saved).not.toContain("Company footer")

    // A second run reuses the saved verdicts and the saved rewrite: no model call at all.
    const callsBefore = mockGenerate.mock.calls.length
    const again = await runner.run({ pluginId: "triage-template", projectPath: projectDir, trigger: "manual" })
    expect(again.state).toBe("done")
    expect(mockGenerate.mock.calls.length).toBe(callsBefore)
  })

  it("runs azure-devops and documents-importer connectors with version-family grouping", async () => {
    const portBundle = createWorkerPorts(() => {}, createReviewService(() => {}), () => {}, createRunStops())
    installWorkflowPorts(portBundle.ports)

    const docsDir = path.join(tempRoot, "docs-src")
    await fs.mkdir(docsDir, { recursive: true })
    await fs.writeFile(path.join(docsDir, "Roadmap v1.md"), "Draft 1", "utf8")
    await new Promise((r) => setTimeout(r, 25))
    await fs.writeFile(path.join(docsDir, "Roadmap v2.md"), "Author: Jan Jansen\nDraft 2 final", "utf8")
    // An Office file is passed to the host's document reader (mocked here as plain text).
    await fs.writeFile(path.join(docsDir, "Budget.csv.docx"), "Budget table from Word", "utf8")

    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const runner = new PluginRunner(registry, noopBridge)

    await registry.saveSettings({
      pluginId: "documents-importer",
      scope: "project",
      projectPath: projectDir,
      values: { sourceFolders: [{ path: docsDir, includeSubdirs: false }], selfName: "Jan Jansen" },
    })

    const docsRes = await runner.run({
      pluginId: "documents-importer",
      projectPath: projectDir,
      trigger: "manual",
    })
    expect(docsRes.state).toBe("done")
    expect(docsRes.stats?.families).toBe(2)
    const wordOut = await fs.readFile(path.join(projectDir, "raw/sources/documents/doc-budget-csv.md"), "utf8")
    expect(wordOut).toContain("Budget table from Word")
    const docOut = await fs.readFile(path.join(projectDir, "raw/sources/documents/doc-roadmap.md"), "utf8")
    expect(docOut).toContain("authorship: mine")
    expect(docOut).toContain("Draft 2 final")

    const adoRes = await runner.run({
      pluginId: "azure-devops",
      projectPath: projectDir,
      input: {
        fixtureWorkItems: [
          { id: 101, type: "Feature", title: "Search V2", state: "Active", assignedTo: "Sara Lind", changedDate: "2026-11-05" },
          { id: 102, type: "User Story", title: "Add reranker", state: "New", parentId: 101, assignedTo: "Jan Jansen", changedDate: "2026-11-06" },
        ],
      },
      trigger: "manual",
    })
    expect(adoRes.state).toBe("done")
    expect(adoRes.stats?.workItems).toBe(2)
    const snap = await fs.readFile(path.join(projectDir, "raw/sources/work-items/open-work-snapshot.md"), "utf8")
    expect(snap).toContain("Search V2")
    expect(snap).toContain("Add reranker")

    // A later run that only sees the changed story keeps the feature and records the state change.
    const adoRes2 = await runner.run({
      pluginId: "azure-devops",
      projectPath: projectDir,
      input: {
        fixtureWorkItems: [
          { id: 102, type: "User Story", title: "Add reranker", state: "Closed", parentId: 101, assignedTo: "Jan Jansen", changedDate: "2026-11-20" },
        ],
      },
      trigger: "manual",
    })
    expect(adoRes2.state).toBe("done")
    expect(adoRes2.stats?.workItems).toBe(2)
    const workDir = path.join(projectDir, "raw/sources/work-items")
    const storyFile = (await fs.readdir(workDir)).find((f) => f.startsWith("wi-102-"))
    const story = await fs.readFile(path.join(workDir, storyFile ?? ""), "utf8")
    expect(story).toContain("## State changes")
    expect(story).toContain("- 2026-11-06: New")
    expect(story).toContain("- 2026-11-20: Closed")
    expect((await fs.readdir(workDir)).some((f) => f.startsWith("wi-101-"))).toBe(true)

    // With AI filtering on, a new task rated low gets no file, and the items it judged before keep theirs.
    mockGenerate.mockReset()
    mockGenerate.mockImplementation(async (req: { systemPrompt?: string; userPrompt: string }) => ({
      text: JSON.stringify({ scope: "work", value: req.userPrompt.includes("Rename a label") ? "low" : "high", knowledge: "A work item." }),
      role: "light",
      provider: "p",
      model: "m",
    }))
    await registry.saveSettings({ pluginId: "azure-devops", scope: "project", projectPath: projectDir, values: { useAiTriage: true } })
    // Saving a prompt on its own keeps the stored values; saving the built-in text stores no copy of it.
    const snapBefore = await registry.getSettingsSnapshot("azure-devops", projectDir)
    const saved = await registry.saveSettings({
      pluginId: "azure-devops",
      scope: "project",
      projectPath: projectDir,
      prompts: { triage: snapBefore.defaultPrompts.triage ?? "" },
    })
    expect(saved.project.useAiTriage).toBe(true)
    const settingsJson = await fs.readFile(path.join(pluginRoot, "settings/azure-devops.json"), "utf8")
    expect(settingsJson).not.toContain("Azure DevOps work items")
    const adoRes3 = await runner.run({
      pluginId: "azure-devops",
      projectPath: projectDir,
      input: {
        fixtureWorkItems: [
          { id: 103, type: "Task", title: "Rename a label", state: "New", parentId: 101, changedDate: "2026-11-21" },
        ],
      },
      trigger: "manual",
    })
    expect(adoRes3.state).toBe("done")
    expect(String(mockGenerate.mock.calls[0]?.[0]?.systemPrompt ?? "")).toContain("Azure DevOps work items")
    const files = await fs.readdir(workDir)
    expect(files.some((f) => f.startsWith("wi-103-"))).toBe(false)
    expect(files.some((f) => f.startsWith("wi-101-"))).toBe(true)
    expect(files.some((f) => f.startsWith("wi-102-"))).toBe(true)
  })

  it("leaves merge and bot commits out of the Git repository summary", async () => {
    const portBundle = createWorkerPorts(() => {}, createReviewService(() => {}), () => {}, createRunStops())
    installWorkflowPorts(portBundle.ports)
    const repo = path.join(tempRoot, "git-real", "demo-repo")
    await fs.mkdir(repo, { recursive: true })
    // A git hook (the pre-commit check) sets GIT_DIR and similar variables; they would point git, and the
    // plugin's git calls, at the real repository instead of the test one.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("GIT_")) vi.stubEnv(name, undefined)
    }
    const { execFileSync } = await import("node:child_process")
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" })
    git("init", "-q")
    const commit = (author: string, message: string) =>
      git("-c", `user.name=${author}`, "-c", "user.email=dev@example.org", "commit", "-q", "--allow-empty", "-m", message)
    commit("Sam Example", "Add the search page")
    commit("dependabot[bot]", "Bump a library")
    commit("Sam Example", "Merge branch 'feature' into main")

    const registry = new PluginRegistry(pluginRoot, EXAMPLES_DIR)
    await registry.ensureLoaded()
    const runner = new PluginRunner(registry, noopBridge)
    await registry.saveSettings({
      pluginId: "git-repo-importer",
      scope: "project",
      projectPath: projectDir,
      values: { reposFolders: [{ path: path.dirname(repo), includeSubdirs: false }] },
    })
    const res = await runner.run({ pluginId: "git-repo-importer", projectPath: projectDir, trigger: "manual" })
    expect(res.state).toBe("done")
    const summary = await fs.readFile(path.join(projectDir, "raw/sources/code/code-demo-repo.md"), "utf8")
    expect(summary).toContain("Add the search page")
    expect(summary).not.toContain("Bump a library")
    expect(summary).not.toContain("Merge branch")
  })
})
