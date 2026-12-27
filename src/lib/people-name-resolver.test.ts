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

  it("ignores headings, existing non-person titles, greetings, and technical phrases while resolving multi-part names", async () => {
    files.set(
      "/proj/wiki/people/carlos-alvarez-morales.md",
      "---\ntype: person\n---\n\n# Carlos Alvarez Morales\n\nContact: carlos.alvarez.morales@example.com\n",
    )
    files.set(
      "/proj/wiki/projects/voice-control.md",
      '---\ntype: project\ntitle: "Voice Control"\n---\n\n# Voice Control\n',
    )
    files.set(
      "/proj/wiki/sources/meeting-1.md",
      [
        "---",
        "type: source",
        'title: "Meeting 1"',
        "---",
        "",
        "## Synchronized Visualization",
        "",
        "Hey Carlos, we discussed Voice Control, Python Code, and North Valley.",
        "Carlos Alvarez and Elena Rostova presented the Multi-Angle Camera Calibration results.",
        "C. morales followed up by email.",
      ].join("\n"),
    )
    files.set(
      "/proj/wiki/sources/meeting-2.md",
      [
        "---",
        "type: source",
        'title: "Meeting 2"',
        "---",
        "",
        "## Synchronized Visualization",
        "",
        "Hoi Carlos, Voice Control and Python Code updates in North Valley.",
        "Invitees: Elena Rostova, Carlos Alvarez Morales.",
      ].join("\n"),
    )

    const res = await runPeopleNameResolver("/proj")
    expect(res.proposedNewPeople).toBe(1)
    const missingTitles = addedReviews.filter((r) => r.type === "missing-page").map((r) => r.title)
    expect(missingTitles).toEqual(["Create person page: Elena Rostova"])

    const m1 = files.get("/proj/wiki/sources/meeting-1.md") ?? ""
    expect(m1).toContain("[[people/carlos-alvarez-morales|Carlos Alvarez]]")
    const personPage = files.get("/proj/wiki/people/carlos-alvarez-morales.md") ?? ""
    expect(personPage).toContain("C. Morales")
    expect(personPage).not.toContain("C. morales")
  })

  it("does not phonetically link short or common sentence-starting words like His or What to surnames", async () => {
    files.set(
      "/proj/wiki/people/thomas-hayes.md",
      '---\ntype: person\ntitle: "Thomas Hayes"\n---\n\n# Thomas Hayes\n',
    )
    files.set(
      "/proj/wiki/people/marco-vatta.md",
      '---\ntype: person\ntitle: "Marco Vatta"\n---\n\n# Marco Vatta\n',
    )
    files.set(
      "/proj/wiki/sources/mail-1.md",
      '---\ntype: source\ntitle: "Mail 1"\n---\n\nHis note arrived early. What he added next clarified the timeline.\n',
    )

    const res = await runPeopleNameResolver("/proj")
    expect(res.resolvedByRules).toBe(0)
    const mail1 = files.get("/proj/wiki/sources/mail-1.md") ?? ""
    expect(mail1).not.toContain("thomas-hayes")
    expect(mail1).not.toContain("marco-vatta")
  })
})
