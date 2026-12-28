import { describe, expect, it } from "vitest"
import {
  carryOwnedSections,
  extractOwnedSections,
  isProtectedFromIngest,
  restoreOwnedSections,
  stripOwnedSectionMarkers,
} from "./owned-sections"
import { mergePageContent } from "./page-merge"

describe("carryOwnedSections", () => {
  const aliases = (text: string) =>
    `<!-- people-linker:aliases:start -->\n${text}\n<!-- people-linker:aliases:end -->`

  it("adds sections the merged page lost and reports different versions of the same section", () => {
    const pageA = `# A\n\n${aliases("J. Jansen")}\n`
    const pageB = `# B\n\n${aliases("Jan J.")}\n\n<!-- list-builder:refs:start -->\nrefs\n<!-- list-builder:refs:end -->\n`
    const { content, clashes } = carryOwnedSections("# Merged\n\nBody.\n", [pageA, pageB])
    expect(content).toContain(aliases("J. Jansen"))
    expect(content).not.toContain("Jan J.")
    expect(content).toContain("<!-- list-builder:refs:start -->")
    expect(content.endsWith("\n")).toBe(true)
    expect(clashes).toEqual([
      { key: "people-linker:aliases", kept: aliases("J. Jansen"), dropped: aliases("Jan J.") },
    ])
  })

  it("keeps the merged page's own version and changes nothing when all sections are there", () => {
    const merged = `# M\n\n${aliases("Kept")}\n`
    expect(carryOwnedSections(merged, [`# A\n\n${aliases("Kept")}\n`])).toEqual({ content: merged, clashes: [] })
  })

  it("recognises the new and the old form of the app's own markers as the same section", () => {
    const oldForm = "<!-- llm-wiki:recent-start -->\n- a\n<!-- llm-wiki:recent-end -->"
    const newForm = "<!-- llm-wiki:recent:start -->\n- a\n<!-- llm-wiki:recent:end -->"
    expect(extractOwnedSections(oldForm).sections[0]?.key).toBe("llm-wiki:recent")
    expect(extractOwnedSections(newForm).sections[0]?.key).toBe("llm-wiki:recent")
    const images = "<!-- llm-wiki:embedded-images:start -->\n![x](y.png)\n<!-- llm-wiki:embedded-images:end -->\n\nAfter"
    expect(extractOwnedSections(images).sections.map((s) => s.key)).toEqual(["llm-wiki:embedded-images"])
    expect(extractOwnedSections(images).stripped).toContain("After")
  })
})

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
