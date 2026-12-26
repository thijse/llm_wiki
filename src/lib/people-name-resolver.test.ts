import { beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import type { NewReviewItem } from "@/lib/review-items"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { runPeopleNameResolver } from "./people-name-resolver"
import { installWorkflowPorts } from "@/ports"
import { createWorkerPorts } from "@/worker/ports"
import { createReviewService } from "@/worker/review-service"
import { createRunStops } from "./runs"

const files = new Map<string, string>()
const authors: Array<string | undefined> = []
const mockGenerate = vi.hoisted(() => vi.fn())

vi.mock("@/lib/platform-services", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform-services")>("@/lib/platform-services")
  return {
    ...actual,
    generateWithModelRole: mockGenerate,
  }
})

vi.mock("@/commands/fs", () => ({
  createDirectory: async () => {},
  listDirectory: async (dir: string) => {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`
    return Array.from(files.keys())
      .filter((p) => p.startsWith(prefix))
      .map((path) => ({ name: path.split("/").pop() ?? path, path, is_dir: false }))
  },
  readFile: async (path: string) => {
    const content = files.get(path)
    if (content === undefined) throw new Error(`Missing: ${path}`)
    return content
  },
  writeFile: async (path: string, content: string) => {
    authors.push(currentWriteAuthor()?.author)
    files.set(path, content)
  },
  writeFileAtomic: async (path: string, content: string) => {
    files.set(path, content)
  },
}))

describe("people-name-resolver", () => {
  let addedReviews: NewReviewItem[] = []

  beforeEach(() => {
    files.clear()
    authors.length = 0
    addedReviews = []
    mockGenerate.mockReset()

    let whoNow: WriteAuthor | undefined
    setWriteContextStore({
      run: (who, fn) => {
        const prev = whoNow
        whoNow = who
        try {
          return fn()
        } finally {
          whoNow = prev
        }
      },
      get: () => whoNow,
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
        list: () => reviewSvc.list("/proj"),
      },
      () => {},
      createRunStops(),
    )
    worker.setSettings({
      project: { id: "p1", name: "Proj", path: "/proj" },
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

  it("resolves unambiguous names by rules, ambiguous names by AI, leaves low-confidence mentions for review, and proposes recurring new people", async () => {
    files.set(
      "/proj/wiki/people/jan-jansen.md",
      '---\ntype: person\ntitle: "Jan Jansen"\n---\n\n# Jan Jansen\n\nWorks on imaging pipelines.\n',
    )
    files.set(
      "/proj/wiki/people/alex-morgan.md",
      '---\ntype: person\ntitle: "Alex Morgan"\n---\n\n# Alex Morgan\n\nBackend developer.\n',
    )
    files.set(
      "/proj/wiki/people/alex-rivera.md",
      '---\ntype: person\ntitle: "Alex Rivera"\n---\n\n# Alex Rivera\n\nClinical researcher.\n',
    )
    files.set(
      "/proj/wiki/sources/note-1.md",
      '---\ntype: source\ntitle: "Note 1"\n---\n\nMet with J. Jansen and Janssen. Alex reviewed the clinical trial protocol. Clara Novak sent slides.\n',
    )
    files.set(
      "/proj/wiki/sources/note-2.md",
      '---\ntype: source\ntitle: "Note 2"\n---\n\nAlex asked a follow-up question. Clara Novak confirmed the schedule.\n',
    )

    mockGenerate
      .mockResolvedValueOnce({
        text: '{"slug": "alex-rivera", "confidence": 90, "reason": "clinical trial context"}',
        role: "light",
        provider: "openai",
        model: "gpt-light",
      })
      .mockResolvedValueOnce({
        text: '{"slug": "unknown", "confidence": 30, "reason": "not enough context"}',
        role: "light",
        provider: "openai",
        model: "gpt-light",
      })

    const res = await runPeopleNameResolver("/proj")
    expect(res.resolvedByRules).toBe(2) // "J. Jansen" and "Janssen"
    expect(res.resolvedByAi).toBe(1) // "Alex" in note-1
    expect(res.leftForReview).toBe(1) // "Alex" in note-2
    expect(res.proposedNewPeople).toBe(1) // "Clara Novak" across 2 pages

    const note1 = files.get("/proj/wiki/sources/note-1.md") ?? ""
    expect(note1).toContain("[[people/jan-jansen|J. Jansen]]")
    expect(note1).toContain("[[people/jan-jansen|Janssen]]")
    expect(note1).toContain("[[people/alex-rivera|Alex]]")

    const janPage = files.get("/proj/wiki/people/jan-jansen.md") ?? ""
    expect(janPage).toContain("<!-- people-name-resolver:aliases:start -->")
    expect(janPage).toContain("J. Jansen")

    expect(addedReviews.some((r) => r.type === "confirm" && r.title.includes('Ambiguous person mention "Alex"'))).toBe(true)
    expect(addedReviews.some((r) => r.type === "missing-page" && r.title.includes("Clara Novak"))).toBe(true)
    expect(authors.every((a) => a === "librarian:people-name-resolver")).toBe(true)
  })
})
