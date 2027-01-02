import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { appendToTriageDigest, digestSummary, isoWeekOf, renderDigest } from "./triage-digest"

const mockSubmitSourceBatch = vi.hoisted(() =>
  vi.fn(async () => ({ receipts: [], deletedPaths: [], heldDeletions: [], warnings: [] })),
)
vi.mock("@/lib/source-submission", () => ({ submitSourceBatch: mockSubmitSourceBatch }))
vi.mock("@/commands/fs", () => ({
  createDirectory: async (dir: string) => {
    await fs.mkdir(dir, { recursive: true })
  },
  readFile: async (p: string) => fs.readFile(p, "utf8"),
  writeFileAtomic: async (p: string, content: string) => {
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, content, "utf8")
  },
}))

describe("triage digest", () => {
  let projectDir = ""
  beforeEach(async () => {
    mockSubmitSourceBatch.mockClear()
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-digest-"))
  })
  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true })
  })

  it("uses ISO weeks", () => {
    expect(isoWeekOf("2026-11-02")).toBe("2026-w45")
    expect(isoWeekOf("2027-01-01")).toBe("2026-w53")
  })

  it("summarises with the triage sentence, or the start of the body", () => {
    expect(digestSummary("Agreed the date.", "ignored")).toBe("Agreed the date.")
    expect(digestSummary(undefined, "---\ntitle: X\n---\n# X\n\nShort note here.")).toBe("Short note here.")
    expect(digestSummary(undefined, "ignored", "Kim Lee: release moves to May")).toBe("Kim Lee: release moves to May")
    expect(digestSummary("Model line.", "ignored", "Connector line")).toBe("Model line.")
  })

  it("keeps earlier lines of a week when later runs add more", async () => {
    await appendToTriageDigest(projectDir, "teams-chats", [
      { id: "a", title: "Lunch plan", date: "2026-11-02", summary: "Team lunch on Friday." },
    ])
    await appendToTriageDigest(projectDir, "teams-chats", [
      { id: "b", title: "Room booking", date: "2026-11-04", summary: "Room 4 booked.", dataClass: "restricted" },
    ])
    expect(mockSubmitSourceBatch).toHaveBeenCalledTimes(2)
    const second = (mockSubmitSourceBatch.mock.calls[1] as unknown as [{ records: Array<{ id: string; content: string; relativePath: string; dataClass: string }> }])[0]
    expect(second.records).toHaveLength(1)
    expect(second.records[0].id).toBe("triage-digest:2026-w45")
    expect(second.records[0].relativePath).toBe("raw/sources/digests/teams-chats/teams-chats-digest-2026-w45.md")
    expect(second.records[0].content).toContain("Team lunch on Friday.")
    expect(second.records[0].content).toContain("Room 4 booked.")
    expect(second.records[0].dataClass).toBe("restricted")
  })

  it("does nothing for an empty list", async () => {
    expect(await appendToTriageDigest(projectDir, "x", [])).toBeNull()
    expect(mockSubmitSourceBatch).not.toHaveBeenCalled()
  })

  it("renders entries in date order", () => {
    const out = renderDigest("p", "2026-w45", [
      { id: "2", title: "Later", date: "2026-11-05", summary: "b" },
      { id: "1", title: "Earlier", date: "2026-11-03", summary: "a" },
    ])
    expect(out.content.indexOf("Earlier")).toBeLessThan(out.content.indexOf("Later"))
    expect(out.dataClass).toBe("public")
    // The heading comes from source submission; a second one here would show the title twice.
    expect(out.content).not.toMatch(/^# /m)
  })
})
