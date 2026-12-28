import { beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import {
  extractPeopleReviewMeta,
  isPeopleReviewItem,
  reviewIdFor,
  type NewReviewItem,
  type ReviewItem,
} from "@/lib/review-items"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import {
  applyPeopleReviewDecision,
  getPeopleResolverSnapshot,
  runPeopleNameResolver,
} from "./people-name-resolver"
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
      '---\ntype: person\ntitle: "Jan Jansen"\n---\n\n# Jan Jansen\n\nWorks on search indexing pipelines.\n',
    )
    files.set(
      "/proj/wiki/people/alex-morgan.md",
      '---\ntype: person\ntitle: "Alex Morgan"\n---\n\n# Alex Morgan\n\nBackend developer.\n',
    )
    files.set(
      "/proj/wiki/people/alex-rivera.md",
      '---\ntype: person\ntitle: "Alex Rivera"\n---\n\n# Alex Rivera\n\nSecurity engineer.\n',
    )
    files.set(
      "/proj/wiki/sources/note-1.md",
      '---\ntype: source\ntitle: "Note 1"\n---\n\nMet with J. Jansen and Janssen. Alex reviewed the security audit checklist. Clara Novak sent slides.\n',
    )
    files.set(
      "/proj/wiki/sources/note-2.md",
      '---\ntype: source\ntitle: "Note 2"\n---\n\nAlex asked a follow-up question. Clara Novak confirmed the schedule.\n',
    )

    mockGenerate
      .mockResolvedValueOnce({
        text: '{"slug": "alex-rivera", "confidence": 90, "reason": "security audit context"}',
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
        "Carlos Alvarez and Elena Rostova presented the Distributed Cache Replication results.",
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

  it("generates base person pages from grounded email headers, unifies nickname+surname and tussenvoegsels, and resolves top-of-email greetings via bottom-of-email clues", async () => {
    files.set(
      "/proj/wiki/people/clara-hart.md",
      '---\ntype: person\ntitle: "Clara Hart"\n---\n\n# Clara Hart\n\nFinance lead.\n',
    )
    files.set(
      "/proj/wiki/people/robert-jansen.md",
      '---\ntype: person\ntitle: "Robert Jansen"\n---\n\n# Robert Jansen\n\nHardware verification lead.\n',
    )
    files.set(
      "/proj/wiki/people/jan-van-der-berg.md",
      '---\ntype: person\ntitle: "Jan van der Berg"\n---\n\n# Jan van der Berg\n\nEmbedded firmware engineer.\n',
    )
    // Two raw email sources ground "Novak, Clara" <clara.novak@example.org> without an existing person page.
    files.set(
      "/proj/raw/sources/mail/thread-1.md",
      '---\ntype: mail\n---\nFrom: "Novak, Clara" <clara.novak@example.org>\n\nBench setup notes.\n',
    )
    files.set(
      "/proj/raw/sources/mail/thread-2.md",
      '---\ntype: mail\n---\nTo: Clara Novak <clara.novak@example.org>\n\nUpdated acoustic sweep.\n',
    )
    // Wiki note starts with "Hi Clara," at line 1 and only reveals clara.novak@example.org in the footer!
    // Also mentions "Bob Jansen" (nickname of Robert Jansen) and "J. van der Berg" (tussenvoegsel initial).
    files.set(
      "/proj/wiki/sources/email-summary.md",
      [
        "---",
        "type: source",
        'title: "Email Summary"',
        "---",
        "",
        "Hi Clara, thanks for checking the waveform drift with Bob Jansen and J. van der Berg.",
        "",
        "Quoted header: clara.novak@example.org",
      ].join("\n"),
    )

    const res = await runPeopleNameResolver("/proj")
    expect(res.createdPersonPages).toBe(1)
    expect(files.has("/proj/wiki/people/clara-novak.md")).toBe(true)
    expect(mockGenerate).not.toHaveBeenCalled()

    const summary = files.get("/proj/wiki/sources/email-summary.md") ?? ""
    // "Clara" on line 1 linked deterministically to clara-novak (NOT clara-hart) thanks to footer email anchor!
    expect(summary).toContain("[[people/clara-novak|Clara]]")
    expect(summary).toContain("[[people/robert-jansen|Bob Jansen]]")
    expect(summary).toContain("[[people/jan-van-der-berg|J. van der Berg]]")
  })

  it("passes topic-expertise and collaborator clues to AI, recognizes legacy review items, and applies interactive People review decisions into persistent rules", async () => {
    files.set(
      "/proj/wiki/people/alex-morgan.md",
      '---\ntype: person\ntitle: "Alex Morgan"\n---\n\n# Alex Morgan\n\nWorks on distributed storage, raft consensus, and compaction.\n',
    )
    files.set(
      "/proj/wiki/people/alex-rivera.md",
      '---\ntype: person\ntitle: "Alex Rivera"\n---\n\n# Alex Rivera\n\nWorks on compiler optimization, query planning, and vectorizers.\n',
    )
    files.set(
      "/proj/wiki/people/sara-lind.md",
      '---\ntype: person\ntitle: "Sara Lind"\n---\n\n# Sara Lind\n\nSystems lead.\n',
    )
    // Historical page showing Alex Rivera collaborates with Sara Lind on compiler vectorizers.
    files.set(
      "/proj/wiki/sources/prior-study.md",
      '---\ntype: source\ntitle: "Prior Study"\n---\n\n[[people/alex-rivera|Alex Rivera]] and [[people/sara-lind|Sara Lind]] tuned compiler vectorizers.\n',
    )
    // Ambiguous note mentioning Sara Lind + vectorizers + "Alex"
    files.set(
      "/proj/wiki/sources/ambiguous-note.md",
      '---\ntype: source\ntitle: "Ambiguous Note"\n---\n\nSara Lind noted that Alex updated the compiler vectorizers benchmark.\n',
    )

    mockGenerate.mockResolvedValueOnce({
      text: '{"slug": "unknown", "confidence": 55, "reason": "ambiguous"}',
      role: "light",
      provider: "openai",
      model: "gpt-light",
    })

    const res1 = await runPeopleNameResolver("/proj")
    expect(res1.leftForReview).toBe(1)

    // Verify AI received both topic overlap ("compiler", "vectorizers") and collaborator clue ("Sara Lind")!
    const sentPrompt = String(mockGenerate.mock.calls[0]?.[0]?.userPrompt ?? "")
    expect(sentPrompt).toContain("page topic overlap:")
    expect(sentPrompt).toContain("vectorizers")
    expect(sentPrompt).toContain("collaborates with: Sara Lind")

    // Verify both new and legacy People review items are recognized by isPeopleReviewItem + extractPeopleReviewMeta.
    expect(addedReviews).toHaveLength(1)
    expect(isPeopleReviewItem(addedReviews[0] as ReviewItem)).toBe(true)

    const legacyItem: ReviewItem = {
      id: reviewIdFor({ type: "confirm", title: 'Ambiguous person mention "Alex" in wiki/sources/old.md' }),
      type: "confirm",
      title: 'Ambiguous person mention "Alex" in wiki/sources/old.md',
      description: 'Could refer to: Alex Morgan, Alex Rivera.\nExcerpt: "Alex checked it."',
      options: [
        { label: "Link to Alex Morgan", action: "link:people/alex-morgan" },
        { label: "Leave unlinked", action: "dismiss" },
      ],
      resolved: false,
      createdAt: 1,
    }
    expect(isPeopleReviewItem(legacyItem)).toBe(true)
    expect(extractPeopleReviewMeta(legacyItem)).toMatchObject({
      kind: "disambiguate",
      mention: "Alex",
      pagePath: "wiki/sources/old.md",
    })

    // Apply interactive user decision from the People review tab: link "Alex" on ambiguous-note.md to Alex Rivera!
    const snap = await applyPeopleReviewDecision("/proj", {
      kind: "link",
      reviewId: reviewIdFor(addedReviews[0]),
      mention: "Alex",
      targetRelNoExt: "people/alex-rivera",
      pagePaths: ["wiki/sources/ambiguous-note.md"],
      saveGlobalAlias: false,
    })
    expect(files.get("/proj/wiki/sources/ambiguous-note.md")).toContain("[[people/alex-rivera|Alex]]")
    expect(snap.rules.some((r) => r.source === "user" && r.mention === "Alex")).toBe(true)

    // Also test interactive new-person creation via People review decision.
    await applyPeopleReviewDecision("/proj", {
      kind: "create-person",
      fullName: "Nora Lindqvist",
      pagePaths: [],
    })
    const snap2 = await getPeopleResolverSnapshot("/proj")
    expect(snap2.people.some((p) => p.slug === "nora-lindqvist")).toBe(true)
  })

  it("honors local per-project extraStopWords in .llm-wiki/people-resolver-config.json", async () => {
    files.set(
      "/proj/.llm-wiki/people-resolver-config.json",
      JSON.stringify({
        autoCreateMode: "grounded",
        aiConfidenceThreshold: 75,
        minMentionsForNewPerson: 2,
        extraStopWords: ["canary", "mesh"],
      }),
    )
    files.set(
      "/proj/wiki/sources/a.md",
      '---\ntype: source\ntitle: "A"\n---\n\nInvitees: Canary Build, Mesh Viewer, Nora Lindqvist.\n',
    )
    files.set(
      "/proj/wiki/sources/b.md",
      '---\ntype: source\ntitle: "B"\n---\n\nInvitees: Canary Build, Mesh Viewer, Nora Lindqvist.\n',
    )

    const res = await runPeopleNameResolver("/proj")
    expect(res.proposedNewPeople).toBe(1)
    expect(addedReviews.map((r) => r.title)).toEqual(["Create person page: Nora Lindqvist"])
  })
})
