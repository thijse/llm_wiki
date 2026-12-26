import { describe, expect, it } from "vitest"
import {
  extractOwnedSections,
  isProtectedFromIngest,
  restoreOwnedSections,
  stripOwnedSectionMarkers,
} from "./owned-sections"
import { mergePageContent } from "./page-merge"

describe("owned-sections", () => {
  it("extracts owned sections into placeholders and restores them after a merge", async () => {
    const existing = [
      "---",
      "type: person",
      'title: "Jan Jansen"',
      "created: 2026-10-01",
      "updated: 2026-10-01",
      "sources: [mail-1.md]",
      "---",
      "",
      "# Jan Jansen",
      "",
      "Works on imaging.",
      "",
      "<!-- people-linker:aliases:start -->",
      "Also known as: J. Jansen",
      "<!-- people-linker:aliases:end -->",
    ].join("\n")

    const incoming = [
      "---",
      "type: person",
      'title: "Jan Jansen"',
      "created: 2026-10-02",
      "updated: 2026-10-02",
      "sources: [mail-2.md]",
      "---",
      "",
      "# Jan Jansen",
      "",
      "Works on imaging and voice control.",
    ].join("\n")

    let seenExisting = ""
    const merged = await mergePageContent(
      incoming,
      existing,
      async (oldText) => {
        seenExisting = oldText
        return [
          "---",
          "type: person",
          'title: "Jan Jansen"',
          "created: 2026-10-01",
          "updated: 2026-10-02",
          "sources: [mail-1.md, mail-2.md]",
          "---",
          "",
          "# Jan Jansen",
          "",
          "Works on imaging and voice control.",
          "",
          "<!-- llm-wiki-owned:0 -->",
        ].join("\n")
      },
      { sourceFileName: "mail-2.md", pagePath: "wiki/people/jan-jansen.md" },
    )

    expect(seenExisting).toContain("<!-- llm-wiki-owned:0 -->")
    expect(seenExisting).not.toContain("Also known as: J. Jansen")
    expect(merged).toContain("Also known as: J. Jansen")
    expect(merged).toContain("<!-- people-linker:aliases:start -->")
  })

  it("restores legacy markers even when the merge model drops the placeholder", () => {
    const existing = [
      "# Overview",
      "",
      "<!-- llm-wiki:recent-start -->",
      "- Page A",
      "<!-- llm-wiki:recent-end -->",
      "",
      "<!-- llm-wiki:embedded-images -->",
      "![img](a.png)",
    ].join("\n")

    const { stripped, sections } = extractOwnedSections(existing)
    expect(sections).toHaveLength(2)
    expect(stripped).toContain("<!-- llm-wiki-owned:0 -->")
    expect(stripped).toContain("<!-- llm-wiki-owned:1 -->")

    const restored = restoreOwnedSections("# Overview\n\nRewritten.\n", sections)
    expect(restored).toContain("- Page A")
    expect(restored).toContain("![img](a.png)")
  })

  it("strips copied marker comments from newly generated pages", () => {
    const raw = "# Note\n<!-- people-linker:aliases:start -->\nFake\n<!-- people-linker:aliases:end -->\n<!-- llm-wiki:no-agents -->\n"
    const cleaned = stripOwnedSectionMarkers(raw)
    expect(cleaned).not.toContain("people-linker:aliases")
    expect(cleaned).not.toContain("no-agents")
    expect(cleaned).toContain("Fake")
  })

  it("detects no-agents comments and protected_from frontmatter", () => {
    expect(isProtectedFromIngest("# Pinned\n\n<!-- llm-wiki:no-agents -->\n")).toBe(true)
    expect(isProtectedFromIngest("---\nprotected_from: [ingest]\n---\n# Keep\n")).toBe(true)
    expect(isProtectedFromIngest("---\nprotected_from: [plugin:compressor]\n---\n# Keep\n")).toBe(false)
  })
})
