import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAliasCatalogFromPurpose, matchAliasCatalogForText } from "./alias-catalog"
import { listStagingItems, readStagingItem, writeStagingItem } from "./raw-staging-cache"
import { isSourceExcluded, parseExcludePatterns } from "./source-exclusions"
import {
  formatInShortBlock,
  isBulkOrNoiseSource,
  loadTriageCache,
  loadTriageInbox,
  redactSensitiveText,
  selectPrecedents,
  triageSourceCandidates,
} from "./source-triage"
import { resolveTriageInboxItem } from "./triage-inbox-service"

const mockGenerateWithModelRole = vi.hoisted(() => vi.fn())
const mockSubmitSourceBatch = vi.hoisted(() => vi.fn(async () => ({ receipts: [], deletedPaths: [], heldDeletions: [], warnings: [] })))

vi.mock("@/lib/source-submission", () => ({ submitSourceBatch: mockSubmitSourceBatch }))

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
  fileExists: async (p: string) => {
    try {
      await fs.access(p)
      return true
    } catch {
      return false
    }
  },
  listDirectory: async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    return entries.map((e) => ({
      name: e.name,
      path: path.join(dir, e.name).replace(/\\/g, "/"),
      is_dir: e.isDirectory(),
    }))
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

describe("raw staging cache, triage engine, exclusions, and alias catalog", () => {
  let projectDir = ""

  beforeEach(async () => {
    mockGenerateWithModelRole.mockReset()
    mockSubmitSourceBatch.mockClear()
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-triage-"))
    await fs.mkdir(path.join(projectDir, ".llm-wiki"), { recursive: true })
  })

  afterEach(async () => {
    if (projectDir) {
      await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("reads and writes raw staging items without touching raw/sources", async () => {
    await writeStagingItem(projectDir, "outlook-mail", {
      id: "conv-1",
      messageCount: 3,
      attachmentCount: 1,
      latestIso: "2026-11-05T10:00:00Z",
      data: { subject: "Q4 Architecture", messages: ["a", "b", "c"] },
    })

    const readBack = await readStagingItem(projectDir, "outlook-mail", "conv-1")
    expect(readBack?.messageCount).toBe(3)
    expect(readBack?.attachmentCount).toBe(1)

    const listed = await listStagingItems(projectDir, "outlook-mail")
    expect(listed.length).toBe(1)
    expect(listed[0].id).toBe("conv-1")
  })

  it("redacts secrets, phones, and meeting join blocks and filters noise", () => {
    const raw = [
      "API key: sk-1234567890abcdef123456",
      "Call me at +31 40 123 4567",
      "____________________",
      "Microsoft Teams Need help?",
      "Meeting ID: 123 456 789",
      "Passcode: abcdef",
    ].join("\n")
    const redacted = redactSensitiveText(raw)
    expect(redacted).not.toContain("sk-1234567890abcdef123456")
    expect(redacted).not.toContain("123 4567")
    expect(redacted).toContain("[REDACTED_SECRET]")
    expect(redacted).toContain("[REDACTED_PHONE]")
    expect(redacted).toContain("[Meeting join details removed]")

    expect(
      isBulkOrNoiseSource({
        id: "m1",
        content: "Newsletter body",
        headers: { "List-Unsubscribe": "<mailto:u@example.org>" },
      }).noise,
    ).toBe(true)
    expect(isBulkOrNoiseSource({ id: "48:notes", content: "System" }).noise).toBe(true)
    expect(isBulkOrNoiseSource({ id: "c1", content: "Thanks!" }).noise).toBe(true)
  })

  it("runs Stage 1 light -> Stage 2 medium -> Stage 3 Triage Inbox -> user lock & precedent learning", async () => {
    // Stage 1 returns unsure, Stage 2 returns unsure -> lands in Triage Inbox.
    mockGenerateWithModelRole
      .mockResolvedValueOnce({
        text: JSON.stringify({
          scope: "unsure",
          value: "unsure",
          knowledge: "Possible off-site planning thread.",
          reason: "Could be work or personal",
        }),
        role: "light",
        provider: "openai",
        model: "gpt-light",
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          scope: "unsure",
          value: "unsure",
          knowledge: "Still ambiguous planning thread.",
          reason: "Needs human choice",
        }),
        role: "medium",
        provider: "openai",
        model: "gpt-med",
      })

    const res1 = await triageSourceCandidates(
      projectDir,
      "teams-chats",
      [
        {
          id: "chat-ambig",
          title: "Friday Meetup",
          content: "Are we meeting at 5pm?",
          people: ["Sara Lind"],
          messageCount: 2,
          attachmentCount: 0,
        },
      ],
      { useAi: true },
    )
    expect(res1[0].action).toBe("inbox")
    const inbox = await loadTriageInbox(projectDir)
    expect(inbox.length).toBe(1)
    expect(inbox[0].quote).toBe("Are we meeting at 5pm?")
    expect(inbox[0].mode).toBe("value")

    // Re-running with same message/attachment count hits cache at zero LLM cost!
    const resCached = await triageSourceCandidates(
      projectDir,
      "teams-chats",
      [
        {
          id: "chat-ambig",
          title: "Friday Meetup",
          content: "Are we meeting at 5pm?",
          people: ["Sara Lind"],
          messageCount: 2,
          attachmentCount: 0,
        },
      ],
      { useAi: true },
    )
    expect(resCached[0].action).toBe("inbox")
    expect(mockGenerateWithModelRole).toHaveBeenCalledTimes(2)

    // User resolves in Triage Inbox as work-low -> locks by: "user", clears inbox, adds a digest line.
    const remaining = await resolveTriageInboxItem(projectDir, "teams-chats", "chat-ambig", "work-low")
    expect(remaining).toEqual([])
    expect(mockSubmitSourceBatch).toHaveBeenCalledTimes(1)
    const digestBatch = (mockSubmitSourceBatch.mock.calls[0] as unknown as [{ records: Array<{ id: string; content: string }> }])[0]
    expect(digestBatch.records[0].id).toMatch(/^triage-digest:\d{4}-w\d{2}$/)
    expect(digestBatch.records[0].content).toContain("Friday Meetup: Still ambiguous planning thread.")
    const cache = await loadTriageCache(projectDir)
    expect(cache["teams-chats::chat-ambig"].by).toBe("user")
    expect(cache["teams-chats::chat-ambig"].value).toBe("low")

    // Precedent selection ranks user verdict high for similar title/participant.
    const precedents = selectPrecedents(cache, {
      id: "chat-other",
      title: "Friday Meetup Next Week",
      participants: ["Sara Lind"],
    })
    expect(precedents.length).toBe(1)
    expect(precedents[0].by).toBe("user")

    // Format "In short" block.
    const inShort = formatInShortBlock({
      knowledge: "Approved Q4 roadmap milestones.",
      asks: [{ from: "Sara Lind", to: "Jan Jansen", what: "Share test plan", due: "2026-11-12" }],
      peopleRoles: { "Sara Lind": "Lead Architect" },
    })
    expect(inShort).toContain("**In short:** Approved Q4 roadmap milestones.")
    expect(inShort).toContain("Share test plan (due 2026-11-12)")
    expect(inShort).toContain("Sara Lind (Lead Architect)")
  })

  it("matches exclusion patterns and purpose.md alias catalog entries", () => {
    const patterns = parseExcludePatterns("# comment\nnoreply@\n/^test-skip/\n")
    expect(patterns).toEqual(["noreply@", "/^test-skip/"])
    expect(isSourceExcluded(patterns, { id: "1", title: "Alert from noreply@example.org" })).toBe(true)
    expect(isSourceExcluded(patterns, { id: "test-skip-99", title: "Normal" })).toBe(true)
    expect(isSourceExcluded(patterns, { id: "2", title: "Architecture Notes" })).toBe(false)

    const catalog = parseAliasCatalogFromPurpose(
      "- **Project Atlas** (aliases: Atlas, PA; domain: atlas.example.org)\n",
    )
    expect(catalog.length).toBe(1)
    expect(matchAliasCatalogForText(catalog, "Email from lead@atlas.example.org")).toEqual([
      "Project Atlas",
    ])
  })

  it("uses the connector's prompt with shared parts, its role, and judges again after a prompt change", async () => {
    await fs.writeFile(
      path.join(projectDir, "purpose.md"),
      "- **Project Atlas** (aliases: Atlas, PA; domain: atlas.example.org)\n",
    )
    await fs.writeFile(
      path.join(projectDir, ".llm-wiki", "triage-prompt-parts.json"),
      '// parts\n{ "owner": "Sam Example", "notes": "Budget items always matter.", }\n',
    )
    mockGenerateWithModelRole.mockResolvedValue({
      text: '```json\n{"scope":"work","value":"low","category":"status update","people":["Kim Lee"],"knowledge":"Weekly status."}\n```',
      role: "medium",
      provider: "openai",
      model: "m",
    })
    const candidate = {
      id: "mail-1",
      title: "Status",
      content: "The status is green.",
      group: "kim@example.org",
      facts: ["Has a List-Id header"],
      messageCount: 1,
    }
    const first = await triageSourceCandidates(projectDir, "mail", [candidate], {
      useAi: true,
      systemPrompt: "Sort mail for {{owner}}.\n{{projects}}\n{{notes}}\n{{json-only}}\n{{verdict-format}}",
      role: "medium",
    })
    expect(first[0].action).toBe("low")
    expect(first[0].verdict.category).toBe("status update")
    expect(first[0].verdict.people).toEqual(["Kim Lee"])
    const call = mockGenerateWithModelRole.mock.calls[0][0] as { role: string; systemPrompt: string; userPrompt: string }
    expect(call.role).toBe("medium")
    expect(call.systemPrompt).toContain("Sort mail for Sam Example.")
    expect(call.systemPrompt).toContain("Project Atlas (also called Atlas, PA)")
    expect(call.systemPrompt).toContain("Budget items always matter.")
    expect(call.systemPrompt).not.toContain("{{")
    expect(call.userPrompt).toContain("- Has a List-Id header")

    // Same prompt: the saved verdict is used. A changed prompt: the item is judged again.
    await triageSourceCandidates(projectDir, "mail", [candidate], { useAi: true, systemPrompt: "Sort mail for {{owner}}.", role: "medium" })
    const callsAfterChange = mockGenerateWithModelRole.mock.calls.length
    await triageSourceCandidates(projectDir, "mail", [candidate], { useAi: true, systemPrompt: "Sort mail for {{owner}}.", role: "medium" })
    expect(mockGenerateWithModelRole.mock.calls.length).toBe(callsAfterChange)
    expect(callsAfterChange).toBe(2)

    // Earlier verdicts in the same group are shown to the model.
    const other = await triageSourceCandidates(projectDir, "mail", [{ ...candidate, id: "mail-2", title: "Other" }], {
      useAi: true,
      systemPrompt: "Sort mail for {{owner}}.",
      role: "medium",
    })
    expect(other[0].action).toBe("low")
    const calls = mockGenerateWithModelRole.mock.calls
    const lastCall = calls[calls.length - 1][0] as { userPrompt: string }
    expect(lastCall.userPrompt).toContain('"Status": scope=work, value=low')
  })

  it("asks only work or personal in scope-only mode, and can leave items out when the model fails", async () => {
    mockGenerateWithModelRole.mockResolvedValueOnce({ text: '{"scope":"personal","reason":"holiday"}', role: "light", provider: "p", model: "m" })
    const scoped = await triageSourceCandidates(
      projectDir,
      "ai-chats",
      [{ id: "c1", title: "Trip ideas", content: "Where should I go on holiday?" }],
      { useAi: true, mode: "scope-only" },
    )
    expect(scoped[0].action).toBe("skip")
    const system = (mockGenerateWithModelRole.mock.calls[0][0] as { systemPrompt: string }).systemPrompt
    expect(system).not.toContain('"value"')

    mockGenerateWithModelRole.mockRejectedValue(new Error("offline"))
    const failed = await triageSourceCandidates(
      projectDir,
      "mail",
      [{ id: "m9", title: "Plan", content: "The plan for next week." }],
      { useAi: true, onModelFailure: "leave-out" },
    )
    expect(failed[0].action).toBe("skip")
    const kept = await triageSourceCandidates(
      projectDir,
      "mail",
      [{ id: "m9", title: "Plan", content: "The plan for next week." }],
      { useAi: true },
    )
    expect(kept[0].action).toBe("high")
    // Neither failure was saved, so a later run with a working model judges the item.
    expect((await loadTriageCache(projectDir))["mail::m9"]).toBeUndefined()
  })

  it("saves nothing in a dry run, ignores answers without a valid verdict, and keeps precedents per plugin", async () => {
    const item = { id: "n1", title: "Plan", content: "The plan for next week." }
    mockGenerateWithModelRole.mockResolvedValue({ text: '{"scope":"work","value":"high"}', role: "light", provider: "p", model: "m" })
    const dry = await triageSourceCandidates(projectDir, "mail", [item], { useAi: true, persist: false })
    expect(dry[0].action).toBe("high")
    expect(await loadTriageCache(projectDir)).toEqual({})

    // An answer with only a reason is not a verdict: both looks fail, so nothing is saved and the item is kept.
    mockGenerateWithModelRole.mockReset()
    mockGenerateWithModelRole.mockResolvedValue({ text: '{"reason":"hmm"}', role: "light", provider: "p", model: "m" })
    const vague = await triageSourceCandidates(projectDir, "mail", [item], { useAi: true })
    expect(vague[0].verdict.reason).toBe("The model gave no usable answer; kept")
    expect(mockGenerateWithModelRole).toHaveBeenCalledTimes(2)
    expect(await loadTriageCache(projectDir)).toEqual({})

    const cache = {
      "chats::a": { id: "a", pluginId: "chats", title: "Plan review", scope: "work", value: "high", messageCount: 1, attachmentCount: 0, by: "user", updatedAt: "2026-01-01" },
      "mail::b": { id: "b", pluginId: "mail", title: "Plan review", scope: "work", value: "low", messageCount: 1, attachmentCount: 0, by: "user", updatedAt: "2026-01-01" },
    } as const
    const same = selectPrecedents(cache as never, { id: "x", title: "Plan review notes", pluginId: "mail" })
    expect(same.map((p) => p.id)).toEqual(["b"])

    // Editing the shared parts does not make items be judged again.
    mockGenerateWithModelRole.mockReset()
    mockGenerateWithModelRole.mockResolvedValue({ text: '{"scope":"work","value":"high"}', role: "light", provider: "p", model: "m" })
    await triageSourceCandidates(projectDir, "mail", [item], { useAi: true })
    await fs.writeFile(path.join(projectDir, ".llm-wiki", "triage-prompt-parts.json"), '{ "owner": "Someone Else" }')
    await triageSourceCandidates(projectDir, "mail", [item], { useAi: true })
    expect(mockGenerateWithModelRole).toHaveBeenCalledTimes(1)
  })
})
