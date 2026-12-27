import { beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor } from "@/commands/write-context"
import { runListBuilder } from "./list-builder"
import { runSourceListLinker } from "./source-list-linker"

const files = new Map<string, string>()
const authors: Array<string | undefined> = []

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
}))

vi.mock("@/ports", async () => {
  const actual = await vi.importActual<typeof import("@/ports")>("@/ports")
  return {
    ...actual,
    runs: () => ({
      start: () => "run_1",
      update: () => {},
      log: () => {},
      finish: () => {},
      onStop: () => () => {},
    }),
  }
})

describe("built-in librarians", () => {
  beforeEach(() => {
    files.clear()
    authors.length = 0
  })

  it("source-list-linker adds an owned sources-by-date section and is idempotent", async () => {
    files.set(
      "/proj/wiki/sources/mail-2026-10-05-budget.md",
      "---\ntype: mail\ntitle: \"Budget review\"\ndate: 2026-10-05\nsources: [mail-2026-10-05-budget.md]\n---\n\nDiscussed with [[people/jan-jansen]].\n",
    )
    files.set(
      "/proj/wiki/sources/mail-2026-11-02-follow-up.md",
      "---\ntype: mail\ntitle: \"Follow up\"\ndate: 2026-11-02\nsources: [mail-2026-11-02-follow-up.md]\n---\n\nNote.\n",
    )
    files.set(
      "/proj/wiki/people/jan-jansen.md",
      "---\ntype: person\ntitle: \"Jan Jansen\"\nsources: [mail-2026-11-02-follow-up.md]\n---\n\n# Jan Jansen\n",
    )

    const first = await runSourceListLinker("/proj")
    expect(first.updatedPages).toBe(1)
    const updated = files.get("/proj/wiki/people/jan-jansen.md") ?? ""
    expect(updated).toContain("<!-- source-list-linker:sources:start -->")
    expect(updated).toContain("2026-11-02 — [[sources/mail-2026-11-02-follow-up|Follow up]] (mail)")
    expect(updated).toContain("2026-10-05 — [[sources/mail-2026-10-05-budget|Budget review]] (mail)")
    expect(authors).toEqual(["librarian:source-list-linker"])

    const second = await runSourceListLinker("/proj")
    expect(second.updatedPages).toBe(0)
    expect(authors).toHaveLength(1)
  })

  it("list-builder creates deterministic inventory and open-items pages and is idempotent", async () => {
    files.set(
      "/proj/wiki/sources/mail-2026-12-01-plan.md",
      "---\ntype: mail\ntitle: \"Q1 Plan\"\ndate: 2026-12-01\n---\n\n- [ ] Send updated slides\n",
    )
    files.set(
      "/proj/wiki/people/jan-jansen.md",
      "---\ntype: person\ntitle: \"Jan Jansen\"\n---\n\n- [ ] Review budget\n",
    )

    const first = await runListBuilder("/proj")
    expect(first.writtenLists).toBe(3)
    expect(first.sourceCount).toBe(1)
    expect(first.openItemCount).toBe(2)
    expect(files.get("/proj/wiki/lists/sources-inventory.md")).toContain("2026-12-01 — [[sources/mail-2026-12-01-plan|Q1 Plan]]")
    expect(files.get("/proj/wiki/lists/open-items.md")).toContain("- [ ] Send updated slides")
    expect(files.get("/proj/wiki/lists/open-items.md")).toContain("- [ ] Review budget")
    expect(files.get("/proj/wiki/lists/pages-by-type.md")).toContain("[[people/jan-jansen|Jan Jansen]]")
    expect(authors.every((a) => a === "librarian:list-builder")).toBe(true)

    const second = await runListBuilder("/proj")
    expect(second.writtenLists).toBe(0)
  })

  it("list-builder extracts open actions from headings, inline markers, and connector frontmatter", async () => {
    files.set(
      "/proj/wiki/sources/mail-2026-10-12-update.md",
      "---\ntype: source\nconnector: mail\ntitle: \"October Update\"\ndate: 2026-10-12\n---\n\nSummary.\n",
    )
    files.set(
      "/proj/wiki/projects/alpha.md",
      [
        "---",
        "type: project",
        "title: \"Project Alpha\"",
        "---",
        "",
        "## Overview",
        "",
        "**Open action:** Confirm the license key with the vendor.",
        "",
        "## Open actions",
        "",
        "- Finalize the benchmark dataset by Friday",
        "- Share the draft slides with the review team",
        "",
        "## Risks",
        "",
        "- Hardware delivery could slip",
      ].join("\n"),
    )

    const res = await runListBuilder("/proj")
    expect(res.openItemCount).toBe(3)
    const openMd = files.get("/proj/wiki/lists/open-items.md") ?? ""
    expect(openMd).toContain("Confirm the license key with the vendor.")
    expect(openMd).toContain("Finalize the benchmark dataset by Friday")
    expect(openMd).toContain("Share the draft slides with the review team")
    expect(openMd).not.toContain("Hardware delivery could slip")
    expect(files.get("/proj/wiki/lists/sources-inventory.md")).toContain("(mail)")
  })
})
