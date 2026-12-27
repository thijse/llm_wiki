import { describe, it, expect } from "vitest"
import {
  normalizeMalformedWikilinks,
  sanitizeIngestedFileContent,
} from "./ingest-sanitize"

describe("sanitizeIngestedFileContent", () => {
  it("returns clean content unchanged", () => {
    const input = `---\ntype: entity\ntitle: Foo\n---\n\n# Foo\n\nbody`
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("strips a ```yaml-wrapped document and leaves the frontmatter block standard", () => {
    const input =
      "```yaml\n---\ntype: entity\ntitle: Accumulibacter\n---\n\n# Body\n```"
    const out = sanitizeIngestedFileContent(input)
    expect(out).toBe("---\ntype: entity\ntitle: Accumulibacter\n---\n\n# Body")
  })

  it("strips a ```md-wrapped document", () => {
    const input = "```md\n---\ntype: x\n---\nbody\n```"
    const out = sanitizeIngestedFileContent(input)
    expect(out).toBe("---\ntype: x\n---\nbody")
  })

  it("strips a ```markdown-wrapped document", () => {
    const input = "```markdown\n---\ntype: x\n---\nbody\n```"
    expect(sanitizeIngestedFileContent(input)).toBe("---\ntype: x\n---\nbody")
  })

  it("strips a bare ```-wrapped document (no lang)", () => {
    const input = "```\n---\ntype: x\n---\nbody\n```"
    expect(sanitizeIngestedFileContent(input)).toBe("---\ntype: x\n---\nbody")
  })

  it("strips a ```yaml fence wrapping only the frontmatter", () => {
    const input = "```yaml\n---\ntype: x\n---\n```\n\n# Body"
    expect(sanitizeIngestedFileContent(input)).toBe("---\ntype: x\n---\n\n# Body")
  })

  it("strips a frontmatter fence after leading blank lines with a case-insensitive label", () => {
    const input = "\n  \n```YAML\n---\ntype: x\n---\n```\n# Body"
    expect(sanitizeIngestedFileContent(input)).toBe("---\ntype: x\n---\n# Body")
  })

  it("strips a CRLF fence around empty frontmatter", () => {
    const input = "```yaml\r\n---\r\n---\r\n```\r\n\r\n# Body"
    expect(sanitizeIngestedFileContent(input)).toBe("---\r\n---\r\n\r\n# Body")
  })

  it("does NOT strip a non-fence-wrapped document containing a fenced code block in the body", () => {
    const input =
      "---\ntype: x\n---\n\n# Heading\n\n```js\nconsole.log('hi')\n```\n\nmore body"
    // The leading line is `---`, not a fence opener, so stripping
    // doesn't fire. Body fences are preserved verbatim.
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("does NOT strip a partially-fenced document (open fence but no matching close)", () => {
    const input = "```yaml\n---\ntype: x\n---\nbody"
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("strips a leading `frontmatter:` key prefix when followed by a real --- block", () => {
    const input =
      "frontmatter:\n---\ntype: entity\ntitle: LSTM\n---\n\n# Body"
    expect(sanitizeIngestedFileContent(input)).toBe(
      "---\ntype: entity\ntitle: LSTM\n---\n\n# Body",
    )
  })

  it("repairs a missing opening frontmatter fence when the closing fence is present", () => {
    const input =
      "\n\ntype: entity\ntitle: \"Foo: Bar\"\nsources: [foo.pdf]\n---\n\n# Foo\n\nBody"
    expect(sanitizeIngestedFileContent(input)).toBe(
      "---\ntype: entity\ntitle: \"Foo: Bar\"\nsources: [foo.pdf]\n---\n\n# Foo\n\nBody",
    )
  })

  it("does NOT invent frontmatter when a body line only looks like metadata", () => {
    const input = "title: A research question\n\n# Notes\n\nBody"
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("does NOT strip the word `frontmatter:` when it appears mid-document (in prose)", () => {
    const input = "---\ntype: x\n---\n\nThe frontmatter: of this doc is above."
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("repairs an invalid `key: [[a]], [[b]]` wikilink list inside frontmatter", () => {
    const input =
      "---\ntype: entity\nrelated: [[a]], [[b]], [[c]]\n---\n\nbody"
    expect(sanitizeIngestedFileContent(input)).toBe(
      `---\ntype: entity\nrelated: ["[[a]]", "[[b]]", "[[c]]"]\n---\n\nbody`,
    )
  })

  it("repairs a wikilink list without corrupting CRLF frontmatter", () => {
    const input = "---\r\ntype: entity\r\nrelated: [[a]], [[b]]\r\n---\r\n# Body\r\n"
    expect(sanitizeIngestedFileContent(input)).toBe(
      "---\r\ntype: entity\r\nrelated: [\"[[a]]\", \"[[b]]\"]\r\n---\r\n# Body\r\n",
    )
  })

  it("doesn't touch a single `key: [[a]]` (not a list — leave the user's intent alone)", () => {
    const input = `---\nrelated: [[a]]\n---\nbody`
    // Single-element nested-array form is rare but legal YAML;
    // we only repair the multi-comma form which is unambiguously
    // an LLM mistake.
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("doesn't touch wikilink-style text that appears in the body", () => {
    const input = "---\ntype: x\n---\n\nrelated: [[a]], [[b]] in body prose"
    // Repair only fires inside the frontmatter block; body
    // content is verbatim.
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("composes all three repairs on a real-corpus-shaped input", () => {
    const input =
      "```yaml\nfrontmatter:\n---\ntype: entity\nrelated: [[a]], [[b]]\n---\n\n# Body\n```"
    const out = sanitizeIngestedFileContent(input)
    expect(out).toBe(
      `---\ntype: entity\nrelated: ["[[a]]", "[[b]]"]\n---\n\n# Body`,
    )
  })
})

describe("normalizeMalformedWikilinks", () => {
  it("converts numeric wikilinks and wrapped citation sequences to citations", () => {
    const input = "One [[1]], several [[12], [14], [15]], and page [[2026]]."
    expect(normalizeMalformedWikilinks(input)).toBe(
      "One [1], several [12], [14], [15], and page [[2026]].",
    )
  })

  it("repairs an aliased wikilink with one missing closing bracket", () => {
    expect(normalizeMalformedWikilinks("See **[[target|label]** now."))
      .toBe("See **[[target|label]]** now.")
  })

  it("preserves frontmatter, code, embeds, and Markdown links", () => {
    const input = [
      "---",
      "related: ['[[4]]']",
      "---",
      "`[[5]]` and ![[asset|preview]",
      "[label](https://example.test) with [[target|alias]",
      "```md",
      "[[6]] [[code|sample]",
      "```",
    ].join("\n")
    expect(normalizeMalformedWikilinks(input)).toBe(input)
  })

  it.each([
    "[[1]](https://example.test)",
    "![[1]]",
    "[[2024]]",
    "[[a|b]]",
    "[[a]",
    "[[a|see [1]]",
    "[[a|b]]]",
  ])("does not rewrite valid or ambiguous syntax: %s", (input) => {
    expect(normalizeMalformedWikilinks(input)).toBe(input)
  })

  it("preserves numeric wikilinks in inline and blockquoted fenced code", () => {
    const input = [
      "a `` b `[[1]]` c",
      "> ```md",
      "> [[2]]",
      "> ```",
      "> > ~~~~md",
      "> > [[3]]",
      "> > ~~~~",
    ].join("\n")
    expect(normalizeMalformedWikilinks(input)).toBe(input)
  })

  it("recognizes empty frontmatter and preserves CRLF", () => {
    expect(normalizeMalformedWikilinks("---\n---\nbody [[1]]\n---\nx"))
      .toBe("---\n---\nbody [1]\n---\nx")
    expect(normalizeMalformedWikilinks("x\r\n[[1]]\r\n"))
      .toBe("x\r\n[1]\r\n")
  })

  it("does not mistake body horizontal rules for frontmatter", () => {
    const input = "Intro\n\n---\n\nSee [[1]]\n\n---\n\nTail [[2]]\n"
    expect(normalizeMalformedWikilinks(input)).toBe(
      "Intro\n\n---\n\nSee [1]\n\n---\n\nTail [2]\n",
    )
  })

  it("normalizes nested list citations while preserving code and math blocks", () => {
    const input = [
      "- item",
      "    - nested [[1]]",
      "    const matrix = [[2]]",
      "$$",
      "[[3], [4]]",
      "$$",
      "<pre>",
      "[[5]]",
      "</pre>",
    ].join("\n")
    expect(normalizeMalformedWikilinks(input)).toBe([
      "- item",
      "    - nested [1]",
      "    const matrix = [[2]]",
      "$$",
      "[[3], [4]]",
      "$$",
      "<pre>",
      "[[5]]",
      "</pre>",
    ].join("\n"))
  })

  it("preserves BOM frontmatter and is idempotent for triple brackets", () => {
    const input = "\uFEFF---\nrelated: ['[[1]]']\n---\n[[[1]]] and [[2]]"
    const once = normalizeMalformedWikilinks(input)
    expect(once).toBe("\uFEFF---\nrelated: ['[[1]]']\n---\n[[[1]]] and [2]")
    expect(normalizeMalformedWikilinks(once)).toBe(once)
  })

  it("applies body normalization through the public ingest sanitizer", () => {
    const input = "---\ntype: entity\nrelated: ['[[4]]']\n---\nBody [[1]] and [[target|alias]"
    expect(sanitizeIngestedFileContent(input)).toBe(
      "---\ntype: entity\nrelated: ['[[4]]']\n---\nBody [1] and [[target|alias]]",
    )
  })

  it("is idempotent", () => {
    const once = normalizeMalformedWikilinks("[[1]] [[target|alias] [[2], [3]]")
    expect(normalizeMalformedWikilinks(once)).toBe(once)
  })
})

describe("normalizeBlockScalarsInFrontmatter (via sanitizeIngestedFileContent)", () => {
  it("normalises a folded block scalar (>-) to a plain inline string", () => {
    const input = [
      "---",
      "type: entity",
      "description: >-",
      "  A long description",
      "  that the LLM folded.",
      "---",
      "",
      "# Body",
    ].join("\n")
    const out = sanitizeIngestedFileContent(input)
    expect(out).toMatch(/^---\n/)
    expect(out).toMatch(/description: A long description that the LLM folded\./)
    // Block scalar indicator must be gone
    expect(out).not.toMatch(/description: >-/)
    expect(out).toMatch(/---\n\n# Body$/)
  })

  it("normalises a literal block scalar (|-) collapsing embedded newlines to spaces", () => {
    const input = [
      "---",
      "type: entity",
      "description: |-",
      "  Line one.",
      "  Line two.",
      "---",
      "",
      "# Body",
    ].join("\n")
    const out = sanitizeIngestedFileContent(input)
    expect(out).not.toMatch(/\|-/)
    // Both lines collapsed to a single space-separated string
    expect(out).toMatch(/description:.*Line one\..*Line two\./)
  })

  it("normalises a folded block scalar without chomping (>)", () => {
    const input = "---\ntitle: >\n  Folded Title\n---\n\n# Body"
    const out = sanitizeIngestedFileContent(input)
    expect(out).not.toMatch(/title: >/)
    expect(out).toMatch(/title:.*Folded Title/)
  })


  it("preserves CRLF and whitespace-padded frontmatter fences", () => {
    const input = [
      "--- ",
      "type: entity",
      "description: >-",
      "  A Windows-line-ending description.",
      "--- ",
      "",
      "# Body",
    ].join("\r\n")
    const out = sanitizeIngestedFileContent(input)
    expect(out).toMatch(/^--- \r\n/)
    expect(out).toContain("description: A Windows-line-ending description.")
    expect(out).toMatch(/\r\n--- \r\n\r\n# Body$/)
  })

  it("changes only the block scalar while preserving surrounding YAML formatting", () => {
    const input = [
      "--- ",
      "# keep this comment",
      "type: entity",
      "title: 'Quoted: title'",
      "description: >-",
      "  A folded description",
      "  with two lines.",
      "tags: [foo, \"bar\"] # keep inline comment",
      "--- ",
      "",
      "# Body",
    ].join("\r\n")
    const expected = [
      "--- ",
      "# keep this comment",
      "type: entity",
      "title: 'Quoted: title'",
      "description: A folded description with two lines.",
      "tags: [foo, \"bar\"] # keep inline comment",
      "--- ",
      "",
      "# Body",
    ].join("\r\n")

    expect(sanitizeIngestedFileContent(input)).toBe(expected)
  })

  it("is a no-op when frontmatter has no block scalar indicators", () => {
    const input = "---\ntype: entity\ntitle: Short\ndescription: A plain description.\n---\n\n# Body"
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("is a no-op when there is no frontmatter", () => {
    const input = "# Just a heading\n\nsome body text"
    expect(sanitizeIngestedFileContent(input)).toBe(input)
  })

  it("preserves non-description fields when normalising a block scalar", () => {
    const input = [
      "---",
      "type: entity",
      "title: My Title",
      "description: >-",
      "  Block scalar value.",
      "tags:",
      "  - foo",
      "  - bar",
      "---",
      "",
      "# Body",
    ].join("\n")
    const out = sanitizeIngestedFileContent(input)
    expect(out).toMatch(/type: entity/)
    expect(out).toMatch(/title: My Title/)
    expect(out).toMatch(/description:.*Block scalar value\./)
    // Tags array must survive
    expect(out).toMatch(/foo/)
    expect(out).toMatch(/bar/)
    expect(out).not.toMatch(/>-/)
  })

  it("composes block scalar normalisation with code-fence stripping", () => {
    const input = [
      "```yaml",
      "---",
      "type: entity",
      "description: >-",
      "  Fenced and folded.",
      "---",
      "",
      "# Body",
      "```",
    ].join("\n")
    const out = sanitizeIngestedFileContent(input)
    expect(out).not.toMatch(/```/)
    expect(out).not.toMatch(/>-/)
    expect(out).toMatch(/description:.*Fenced and folded\./)
  })
})
