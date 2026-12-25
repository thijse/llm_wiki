import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)
const enqueueSourceIngest = vi.hoisted(() => vi.fn(async () => ["task-1"]))
vi.mock("@/lib/source-lifecycle", () => ({ enqueueSourceIngest }))

import { importMailFolder } from "./mail-import"
import { useRunStore } from "@/stores/run-store"
import { useWikiStore } from "@/stores/wiki-store"

function eml(id: string, subject: string, date: string, body: string, extra: string[] = []): string {
  return [`Message-ID: <${id}@example.com>`, "From: Alex Example <alex@example.com>", "To: sam@example.com",
    `Subject: ${subject}`, `Date: ${date}`, ...extra, "", body, ""].join("\r\n")
}

describe("importMailFolder", () => {
  let project: { path: string; cleanup: () => Promise<void> }
  let inbox: { path: string; cleanup: () => Promise<void> }

  beforeEach(async () => {
    vi.clearAllMocks()
    project = await createTempProject("mail-project")
    inbox = await createTempProject("mail-inbox")
    useWikiStore.setState({ project: { id: "p1", name: "P", path: project.path } })
    await writeFileRaw(`${inbox.path}/a.eml`, eml("a", "Budget", "Mon, 3 Mar 2025 09:00:00 +0000", "Please check the budget."))
    await writeFileRaw(`${inbox.path}/sub/b.eml`, eml("b", "Re: Budget", "Tue, 4 Mar 2025 09:00:00 +0000", "Checked, looks fine.",
      ["In-Reply-To: <a@example.com>", "References: <a@example.com>"]))
    await writeFileRaw(`${inbox.path}/news.eml`, eml("n", "Weekly news", "Wed, 5 Mar 2025 09:00:00 +0000", "News.",
      ["List-Unsubscribe: <mailto:leave@example.com>"]))
    await writeFileRaw(`${inbox.path}/notes.txt`, "not a mail")
  })

  afterEach(async () => {
    await project.cleanup()
    await inbox.cleanup()
  })

  it("writes one file per conversation, skips list mail, queues the new files, and records a run", async () => {
    const result = await importMailFolder({ id: "p1", name: "P", path: project.path }, inbox.path)
    expect(result).toMatchObject({ mailFiles: 3, messages: 3, conversations: 1, skippedMassMail: 1, failed: [] })
    expect(result.written).toHaveLength(1)
    const content = await readFileRaw(`${project.path}/${result.written[0]}`)
    expect(content).toContain("Please check the budget.")
    expect(content).toContain("Checked, looks fine.")
    expect(content).not.toContain("News.")
    expect(enqueueSourceIngest).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), result.written, expect.anything())
    const run = useRunStore.getState().runs.find((r) => r.activity === "mail-import")
    expect(run).toMatchObject({ state: "done", stats: { mails: 3, conversations: 1, written: 1, skipped: 1 } })
  })

  it("writes nothing the second time, and only the changed conversation after a new reply", async () => {
    const projectRef = { id: "p1", name: "P", path: project.path }
    await importMailFolder(projectRef, inbox.path)
    await expect(importMailFolder(projectRef, inbox.path)).resolves.toMatchObject({ written: [] })

    await writeFileRaw(`${inbox.path}/c.eml`, eml("c", "Re: Budget", "Thu, 6 Mar 2025 09:00:00 +0000", "One more thing.",
      ["References: <a@example.com>"]))
    const third = await importMailFolder(projectRef, inbox.path, { includeMassMail: true })
    expect(third.conversations).toBe(2)
    expect(third.written).toHaveLength(2)
  })
})
