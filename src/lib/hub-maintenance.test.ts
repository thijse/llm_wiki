import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AsyncLocalStorage } from "node:async_hooks"
import { setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { submitChangeset } from "@/lib/change-service"
import {
  buildActivityRollups,
  prioritizeHubsInWikiIndex,
  reviewChangedHubPages,
} from "@/lib/hub-maintenance"
import { installWorkflowPorts } from "@/ports"
import { createRunStops } from "@/lib/runs"
import { createWorkerPorts } from "@/worker/ports"
import { createReviewService } from "@/worker/review-service"

const mockEmbedPage = vi.hoisted(() => vi.fn(async () => {}))
const mockRemovePageEmbedding = vi.hoisted(() => vi.fn(async () => {}))
const mockGenerateWithModelRole = vi.hoisted(() => vi.fn())

vi.mock("@/lib/embedding", () => ({
  embedPage: mockEmbedPage,
  removePageEmbedding: mockRemovePageEmbedding,
  wikiPageIdFromPath: (projectPath: string, fullPath: string) =>
    `${projectPath}::${fullPath}`,
}))

vi.mock("@/lib/platform-services", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform-services")>(
    "@/lib/platform-services",
  )
  return {
    ...actual,
    generateWithModelRole: mockGenerateWithModelRole,
  }
})

vi.mock("@/commands/fs", () => ({
  createDirectory: async (dir: string) => {
    await fs.mkdir(dir, { recursive: true })
  },
  deleteFile: async (p: string) => {
    await fs.rm(p, { force: true })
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
  readFile: async (p: string) => fs.readFile(p, "utf8"),
  writeFile: async (p: string, content: string) => {
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, content, "utf8")
  },
  writeFileAtomic: async (p: string, content: string) => {
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, content, "utf8")
  },
}))

describe("Phase 4 hub maintenance, activity rollups, and submitChangeset re-embedding", () => {
  let projectDir = ""

  beforeEach(async () => {
    mockEmbedPage.mockClear()
    mockRemovePageEmbedding.mockClear()
    mockGenerateWithModelRole.mockReset()
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-hub-"))
    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.mkdir(path.join(projectDir, "wiki/projects"), { recursive: true })
    await fs.mkdir(path.join(projectDir, "raw/sources/meetings"), { recursive: true })

    const store = new AsyncLocalStorage<WriteAuthor>()
    setWriteContextStore({ run: (who, fn) => store.run(who, fn), get: () => store.getStore() })
    const reviewSvc = createReviewService(() => {})
    const worker = createWorkerPorts(() => {}, reviewSvc, () => {}, createRunStops())
    worker.setSettings({
      project: { id: "proj-hub", name: "HubTest", path: projectDir.replace(/\\/g, "/") },
      llmConfig: {
        provider: "openai",
        apiKey: "sk-test",
        model: "gpt-4o",
        ollamaUrl: "http://localhost:11434",
        customEndpoint: "",
        maxContextSize: 120_000,
      },
      providerConfigs: {},
      taskModelRouting: { chatPresetId: null, ingestPresetId: null },
      projectLlmOverride: { enabled: false, presetId: null, model: "" },
      customLlmPresets: [],
      outputLanguage: "English",
      proxyConfig: {
        enabled: false,
        url: "",
        bypassLocal: true,
        acceptInvalidCerts: false,
      },
      searchApiConfig: {
        provider: "none",
        apiKey: "",
        serpApiEngine: "google",
        searXngUrl: "",
        searXngCategories: [],
        providerConfigs: {},
        deepResearchSource: "web",
        anyTxt: {
          enabled: false,
          endpoint: "http://127.0.0.1:9920",
          filterDir: "",
          filterExt: "*",
          limit: 20,
        },
      },
      embeddingConfig: {
        enabled: true,
        endpoint: "http://localhost:11434/v1/embeddings",
        apiKey: "",
        model: "embed",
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
      sourceWatchConfig: {
        enabled: false,
        autoIngest: false,
        persistExtractedMarkdown: false,
        parsingConcurrency: 1,
        ingestConcurrency: 1,
        includeExtensions: [],
        excludeExtensions: [],
        excludeDirs: [],
        excludeGlobs: [],
        maxFileSizeMb: 20,
      },
    })
    installWorkflowPorts(worker.ports)
  })

  afterEach(async () => {
    if (projectDir) {
      await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("prioritizes top-linked hubs in wiki/index.md and builds weekly/monthly activity rollups", async () => {
    await fs.writeFile(path.join(projectDir, "wiki/index.md"), "# Wiki Index\n\n- [[notes/misc]]\n", "utf8")
    await fs.writeFile(
      path.join(projectDir, "wiki/projects/atlas.md"),
      "---\ntype: project\ntitle: Project Atlas\nupdated: 2026-11-10\n---\n# Project Atlas\n",
      "utf8",
    )
    await fs.writeFile(
      path.join(projectDir, "wiki/n1.md"),
      "# Note 1\nSee [[projects/atlas]]\n",
      "utf8",
    )
    await fs.writeFile(
      path.join(projectDir, "wiki/n2.md"),
      "# Note 2\nSee [[projects/atlas]]\n",
      "utf8",
    )
    await fs.writeFile(
      path.join(projectDir, "raw/sources/meetings/m1.md"),
      "---\nconnector: meetings\ndate: 2026-11-03\ntitle: \"Architecture Sync\"\n---\nNotes\n",
      "utf8",
    )

    const updatedIndex = await prioritizeHubsInWikiIndex(projectDir)
    expect(updatedIndex).toBe(true)
    const indexContent = await fs.readFile(path.join(projectDir, "wiki/index.md"), "utf8")
    expect(indexContent).toContain("## Key Hubs")
    expect(indexContent).toContain("[[projects/atlas]] — Project Atlas (2 links)")

    const rollupCount = await buildActivityRollups(projectDir)
    expect(rollupCount).toBe(2)
    const weekly = await fs.readFile(path.join(projectDir, "wiki/lists/weekly-activity.md"), "utf8")
    expect(weekly).toContain("2026-W45")
    expect(weekly).toContain("Architecture Sync")
  })

  it("re-embeds modified pages in submitChangeset and runs heavy-model hub review", async () => {
    await submitChangeset({
      projectPath: projectDir,
      author: "plugin:semantic-linker",
      changes: [
        {
          path: "wiki/projects/atlas.md",
          action: "write",
          mode: "apply",
          content: "---\ntype: project\ntitle: \"Project Atlas\"\nupdated: 2026-11-12\n---\n\n# Project Atlas\n\nActive.\n",
          reason: "Added connection",
        },
      ],
    })
    expect(mockEmbedPage).toHaveBeenCalledTimes(1)

    mockGenerateWithModelRole.mockResolvedValueOnce({
      text: JSON.stringify({ ok: false, issue: "Status says Active but action item from June is still open." }),
      role: "heavy",
      provider: "openai",
      model: "gpt-4o",
    })
    const rev = await reviewChangedHubPages(projectDir)
    expect(rev).toEqual({ checked: 1, flagged: 1 })

    // Unchanged since the last review: not sent to the model again.
    mockGenerateWithModelRole.mockClear()
    expect(await reviewChangedHubPages(projectDir)).toEqual({ checked: 0, flagged: 0 })
    expect(mockGenerateWithModelRole).not.toHaveBeenCalled()
  })

  it("reports a model failure instead of finishing quietly", async () => {
    await fs.mkdir(path.join(projectDir, "wiki/people"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, "wiki/people/sam.md"),
      "---\ntype: person\ntitle: Sam\nupdated: 2026-11-20\n---\n# Sam\n",
      "utf8",
    )
    mockGenerateWithModelRole.mockRejectedValueOnce(new Error("No AI model is configured for role \"heavy\""))
    await expect(reviewChangedHubPages(projectDir)).rejects.toThrow(/could not review hub pages/)
  })
})
