import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, textVersion, type WriteAuthor } from "@/commands/write-context"
import { applyProposedChange, submitChangeset } from "@/lib/change-service"
import {
  describeImageWithModelRole,
  generateWithModelRole,
  getWikiReadiness,
  isProviderAllowedForDataClass,
} from "@/lib/platform-services"
import type { NewReviewItem } from "@/lib/review-items"
import { loadCombinedSchema, setSchemaAddendaProvider } from "@/lib/schema-addenda"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { getSourceSubmissionStatus, submitSourceBatch } from "@/lib/source-submission"
import { installWorkflowPorts, settings } from "@/ports"
import { createWorkerPorts } from "@/worker/ports"
import { createReviewService } from "@/worker/review-service"
import { createRunStops } from "@/lib/runs"

const mockStreamChat = vi.hoisted(() => vi.fn())
const mockInvoke = vi.hoisted(() => vi.fn())
const mockEnqueueInactive = vi.hoisted(() => vi.fn(async () => ["task_1"]))
const heldWrites = new Set<string>()

vi.mock("@/lib/llm-client", () => ({
  streamChat: mockStreamChat,
}))

vi.mock("@/commands/host", () => ({
  invoke: mockInvoke,
  loadStore: async () => ({ get: async () => ({}) }),
}))

vi.mock("@/lib/ingest-queue", () => ({
  enqueueInactiveProjectBatch: mockEnqueueInactive,
  getQueue: () => [{ id: "task_1", projectId: "proj-1", sourcePath: "raw/sources/mail-sync/2026-11-03-budget-update-a0f982.md", status: "pending" }],
  getQueueProjectId: () => "proj-1",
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
  readFile: async (p: string) => fs.readFile(p, "utf8"),
  writeFile: async (p: string, content: string) => {
    if (heldWrites.has(p.replace(/\\/g, "/"))) {
      throw new Error(`Held (re-revert): "plugin:linker" tried to undo a change just made by "user"`)
    }
    const base = currentWriteAuthor()?.baseVersion
    if (base) {
      const current = await fs.readFile(p, "utf8").catch(() => null)
      if (current === null || (await textVersion(current)) !== base) {
        throw new Error(`Conflict: '${p}' changed since it was read`)
      }
    }
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, content, "utf8")
  },
  parseHeldWrite: (err: unknown) => {
    const match = /Held \((re-revert|loop)\): (.+)$/s.exec(err instanceof Error ? err.message : String(err))
    return match ? { kind: match[1], reason: match[2] } : null
  },
  writeFileAtomic: async (p: string, content: string) => {
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, content, "utf8")
  },
  deleteFile: async (p: string) => {
    await fs.rm(p, { force: true })
  },
  listDirectory: async () => [],
}))

describe("Phase 6 shared platform services", () => {
  let projectDir = ""
  let addedReviews: NewReviewItem[] = []

  beforeEach(async () => {
    heldWrites.clear()
    addedReviews = []
    mockStreamChat.mockReset()
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(0)
    mockEnqueueInactive.mockClear()

    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-p6-"))
    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/project.json"),
      JSON.stringify({ id: "proj-1", createdAt: 1 }),
      "utf8",
    )

    let currentWho: WriteAuthor | undefined
    setWriteContextStore({
      run: (who, fn) => {
        const prev = currentWho
        currentWho = who
        try {
          return fn()
        } finally {
          currentWho = prev
        }
      },
      get: () => currentWho,
    })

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
      () => {},
      createRunStops(),
    )
    worker.setSettings({
      project: { id: "proj-1", name: "Test", path: projectDir },
      llmConfig: {
        provider: "openai",
        apiKey: "sk-test",
        model: "gpt-heavy",
        ollamaUrl: "http://localhost:11434",
        customEndpoint: "",
        maxContextSize: 120_000,
      },
      providerConfigs: {},
      taskModelRouting: { chatPresetId: null, ingestPresetId: null },
      projectLlmOverride: { enabled: false, presetId: null, model: "" },
      customLlmPresets: [],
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
        concurrency: 2,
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
        searxngUrl: "",
        apiKey: "",
        anytxtEnabled: false,
        anytxtUrl: "",
        anytxtApiKey: "",
      },
    } as Parameters<typeof worker.setSettings>[0])
    installWorkflowPorts(worker.ports)
  })

  afterEach(async () => {
    setSchemaAddendaProvider(null)
    if (projectDir) {
      await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("enforces data-class policy on models.generate and routes by role", async () => {
    expect(isProviderAllowedForDataClass("openai", "internal", {})).toBe(true)
    expect(isProviderAllowedForDataClass("openai", "restricted", {})).toBe(false)
    expect(isProviderAllowedForDataClass("ollama", "restricted", {})).toBe(true)

    await expect(
      generateWithModelRole({
        projectPath: projectDir,
        role: "heavy",
        userPrompt: "Secret summary",
        dataClass: "restricted",
      }),
    ).rejects.toThrow(/Refused to send "restricted" data/)

    await fs.writeFile(
      path.join(projectDir, ".llm-wiki/data-policy.json"),
      JSON.stringify({ allowedRestrictedProviders: ["openai"] }),
      "utf8",
    )
    mockStreamChat.mockImplementationOnce(async (_cfg, _msgs, cb) => {
      cb.onToken("Approved answer")
      cb.onDone()
    })
    const res = await generateWithModelRole({
      projectPath: projectDir,
      role: "heavy",
      userPrompt: "Secret summary",
      dataClass: "restricted",
    })
    expect(res.text).toBe("Approved answer")
    expect(res.provider).toBe("openai")

    // Role profile routing ("medium") with thinking multiplier and describeImageWithModelRole ("vision").
    const s = settings()
    s.taskModelRouting = {
      chatPresetId: null,
      ingestPresetId: null,
      roleProfiles: {
        medium: { model: "gpt-5-mini", reasoning: { mode: "medium" } },
        vision: { model: "gpt-4.1-mini", reasoning: { mode: "off" } },
      },
    }
    mockStreamChat.mockImplementationOnce(async (cfg, _msgs, cb, _sig, overrides) => {
      expect(cfg.model).toBe("gpt-5-mini")
      expect(overrides?.max_tokens).toBe(1000) // 500 * 2x for medium reasoning
      expect(overrides?.reasoning).toEqual({ mode: "medium" })
      cb.onToken("Medium second look")
      cb.onDone()
    })
    const medRes = await generateWithModelRole({
      projectPath: projectDir,
      role: "medium",
      userPrompt: "Re-evaluate",
      maxTokens: 500,
    })
    expect(medRes.role).toBe("medium")
    expect(medRes.text).toBe("Medium second look")

    mockStreamChat.mockImplementationOnce(async (cfg, msgs, cb) => {
      expect(cfg.model).toBe("gpt-4.1-mini")
      expect(Array.isArray(msgs[0].content)).toBe(true)
      cb.onToken("Diagram of system layers")
      cb.onDone()
    })
    const imgRes = await describeImageWithModelRole({
      projectPath: projectDir,
      imageBase64: "iVBORw0KGgo=",
      mimeType: "image/png",
      dataClass: "internal",
    })
    expect(imgRes.role).toBe("vision")
    expect(imgRes.text).toBe("Diagram of system layers")
  })

  it("checks wiki readiness (written, linked, searchable)", async () => {
    const pageFull = path.join(projectDir, "wiki/concepts/alpha.md")
    await fs.mkdir(path.dirname(pageFull), { recursive: true })
    await fs.writeFile(pageFull, "# Alpha\n\nLinks to [[beta]].\n", "utf8")

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_count_chunks") return 12
      if (cmd === "get_page_links") {
        return { outgoing: [{ title: "Beta", path: "wiki/concepts/beta.md" }], backlinks: [], missing: [] }
      }
      return null
    })

    const readiness = await getWikiReadiness(projectDir, [
      "wiki/concepts/alpha.md",
      "wiki/concepts/missing.md",
    ])
    expect(readiness.allReady).toBe(false)
    expect(readiness.pages[0]).toMatchObject({
      path: "wiki/concepts/alpha.md",
      written: true,
      linked: true,
      searchable: true,
    })
    expect(readiness.pages[1]?.written).toBe(false)
  })

  it("applies valid changes, queues proposals, and turns protected or re-reverted edits into discussions", async () => {
    const receipts1 = await submitChangeset({
      projectPath: projectDir,
      author: "plugin:linker",
      changes: [
        {
          path: "wiki/concepts/one.md",
          content: "# One\n\n<!-- other-plugin:notes:start -->\nOwned text\n<!-- other-plugin:notes:end -->\n",
          reason: "Initial concept page",
        },
        {
          path: "wiki/concepts/two.md",
          mode: "propose",
          content: "# Two\n",
          reason: "Suggest new related concept",
        },
      ],
    })
    expect(receipts1[0]?.outcome).toBe("written")
    expect(receipts1[1]?.outcome).toBe("proposed")
    expect(addedReviews.some((r) => r.type === "suggestion")).toBe(true)

    // Non-owner trying to remove other-plugin's owned section becomes a discussion item.
    const receipts2 = await submitChangeset({
      projectPath: projectDir,
      author: "plugin:compressor",
      changes: [
        {
          path: "wiki/concepts/one.md",
          content: "# One\n\nShortened without owned section.\n",
          reason: "Shorten page",
        },
      ],
    })
    expect(receipts2[0]?.outcome).toBe("discussion")
    expect(addedReviews.some((r) => r.type === "discussion")).toBe(true)

    // The write gate holds a re-revert back; the change becomes a discussion, not an error.
    heldWrites.add(`${projectDir.replace(/\\/g, "/")}/wiki/concepts/three.md`)
    const receipts3 = await submitChangeset({
      projectPath: projectDir,
      author: "plugin:linker",
      changes: [{ path: "wiki/concepts/three.md", content: "# Old\n", reason: "Restore wording" }],
    })
    expect(receipts3[0]).toMatchObject({ outcome: "discussion", note: expect.stringContaining("tried to undo") })
    expect(addedReviews.some((r) => r.title === "Edit conflict (re-revert) on wiki/concepts/three.md")).toBe(true)
  })

  it("stores a proposal with its content and applies it only if the page did not change since", async () => {
    const page = path.join(projectDir, "wiki/concepts/four.md")
    await fs.mkdir(path.dirname(page), { recursive: true })
    await fs.writeFile(page, "# Four\n", "utf8")
    await submitChangeset({
      projectPath: projectDir,
      author: "plugin:compressor",
      changes: [{ path: "wiki/concepts/four.md", mode: "propose", content: "# 4\n", reason: "Shorter title" }],
    })
    const proposal = addedReviews.find((r) => r.proposedChange?.path === "wiki/concepts/four.md")
    expect(proposal?.options.map((o) => o.action)).toEqual(["__apply_proposal__", "dismiss"])
    expect(proposal?.proposedChange).toMatchObject({
      content: "# 4\n",
      author: "plugin:compressor",
      baseVersion: await textVersion("# Four\n"),
    })
    // Nothing is written until the user accepts.
    expect(await fs.readFile(page, "utf8")).toBe("# Four\n")

    const change = proposal?.proposedChange
    if (!change) throw new Error("no proposal stored")
    await fs.writeFile(page, "# Four, edited\n", "utf8")
    await expect(applyProposedChange(projectDir, change)).rejects.toThrow(/changed since it was read/)
    expect(await fs.readFile(page, "utf8")).toBe("# Four, edited\n")

    await fs.writeFile(page, "# Four\n", "utf8")
    await applyProposedChange(projectDir, change)
    expect(await fs.readFile(page, "utf8")).toBe("# 4\n")
  })

  it("refuses broken proposals and pages outside wiki/, and deletes a page when the proposal says so", async () => {
    const base = { action: "write" as const, author: "plugin:x", reason: "r" }
    await expect(applyProposedChange(projectDir, { ...base, path: "wiki/a.md" })).rejects.toThrow(/no content/)
    await expect(applyProposedChange(projectDir, { ...base, path: "../outside.md", content: "x" })).rejects.toThrow(/under wiki/)
    await expect(applyProposedChange(projectDir, { ...base, path: ".llm-wiki/project.json", content: "x" })).rejects.toThrow(/under wiki/)

    const page = path.join(projectDir, "wiki/gone.md")
    await fs.mkdir(path.dirname(page), { recursive: true })
    await fs.writeFile(page, "# Gone\n", "utf8")
    await applyProposedChange(projectDir, { ...base, action: "delete", path: "wiki/gone.md" })
    await expect(fs.access(page)).rejects.toThrow()
  })

  it("lets a maintenance author rewrite its own section, offers discussions only to settle, and protects pages", async () => {
    const rel = "wiki/index.md"
    const full = path.join(projectDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, "# Index\n\n<!-- index-entries:top:start -->\nold\n<!-- index-entries:top:end -->\n", "utf8")
    const own = await submitChangeset({
      projectPath: projectDir,
      author: "maintenance:index-entries",
      changes: [{ path: rel, content: "# Index\n\n<!-- index-entries:top:start -->\nnew\n<!-- index-entries:top:end -->\n", reason: "r" }],
    })
    expect(own[0]?.outcome).toBe("written")

    await submitChangeset({
      projectPath: projectDir,
      author: "plugin:x",
      changes: [{ path: rel, mode: "discussion", reason: "Is this list still useful?" }],
    })
    const discussion = addedReviews.find((r) => r.title === `Discussion on ${rel}`)
    expect(discussion?.options).toEqual([{ label: "Mark as settled", action: "dismiss" }])

    const pinned = path.join(projectDir, "wiki/pinned.md")
    await fs.writeFile(pinned, "---\nprotected_from: [plugin:*]\n---\n# Pinned\n", "utf8")
    const blocked = await submitChangeset({
      projectPath: projectDir,
      author: "plugin:x",
      changes: [{ path: "wiki/pinned.md", content: "# Changed\n", reason: "r" }],
    })
    expect(blocked[0]).toMatchObject({ outcome: "discussion", note: "Page is protected from automated edits" })
    expect(await fs.readFile(pinned, "utf8")).toContain("# Pinned")
  })

  it("submits source batches with receipts, skips unchanged items, enforces stable paths, and holds back bulk deletes", async () => {
    const records = Array.from({ length: 6 }, (_, i) => ({
      id: `msg-${i + 1}`,
      title: `Message ${i + 1}`,
      date: "2026-11-03",
      content: `Body of message ${i + 1}.`,
    }))

    const batch1 = await submitSourceBatch({
      projectPath: projectDir,
      projectId: "proj-1",
      importerId: "mail-sync",
      records,
      checkpoint: "cursor_v1",
    })
    expect(batch1.receipts.every((r) => r.status === "accepted")).toBe(true)
    expect(batch1.checkpoint).toBe("cursor_v1")
    expect(mockEnqueueInactive).toHaveBeenCalledTimes(1)

    // Second submission with identical content does zero writes and returns "unchanged".
    const batch2 = await submitSourceBatch({
      projectPath: projectDir,
      projectId: "proj-1",
      importerId: "mail-sync",
      records,
      checkpoint: "cursor_v2",
    })
    expect(batch2.receipts.every((r) => r.status === "unchanged")).toBe(true)
    expect(mockEnqueueInactive).toHaveBeenCalledTimes(1)

    // Changing relativePath for an existing source id is rejected.
    const badRename = await submitSourceBatch({
      projectPath: projectDir,
      projectId: "proj-1",
      importerId: "mail-sync",
      records: [{ ...records[0], relativePath: "mail/renamed.md" }],
    })
    expect(badRename.receipts[0]?.status).toBe("rejected")

    // Full listing missing 2 of 6 items (>10%) holds back deletions unless confirmed.
    const heldBatch = await submitSourceBatch({
      projectPath: projectDir,
      projectId: "proj-1",
      importerId: "mail-sync",
      listingMode: "full",
      completeListing: true,
      records: records.slice(0, 4),
    })
    expect(heldBatch.heldDeletions).toHaveLength(2)
    expect(heldBatch.deletedPaths).toHaveLength(0)

    // Items left out by triage but still present at the source are named as present and not deleted.
    const presentBatch = await submitSourceBatch({
      projectPath: projectDir,
      projectId: "proj-1",
      importerId: "mail-sync",
      listingMode: "full",
      completeListing: true,
      records: records.slice(0, 4),
      presentIds: records.slice(4).map((r) => r.id),
    })
    expect(presentBatch.heldDeletions).toHaveLength(0)
    expect(presentBatch.deletedPaths).toHaveLength(0)

    const status = await getSourceSubmissionStatus({
      projectPath: projectDir,
      pathOrId: "msg-1",
      importerId: "mail-sync",
    })
    expect(status.accepted).toBe(true)
  })

  it("appends enabled plugin schema addenda to the base schema for ingest prompts", async () => {
    setSchemaAddendaProvider(async () => [
      {
        pluginId: "tag-index",
        pluginName: "Tag Index Builder",
        content: "Keep wiki/lists/tags-index.md intact.",
      },
    ])
    const combined = await loadCombinedSchema("# Base Wiki Schema")
    expect(combined).toContain("# Base Wiki Schema")
    expect(combined).toContain("### Plugin Schema Addendum: Tag Index Builder (tag-index)")
    expect(combined).toContain("Keep wiki/lists/tags-index.md intact.")

    expect(currentWriteAuthor()).toBeUndefined()
  })
})
