import { describe, expect, it } from "vitest"
import {
  ensureCommentHeaderOnRawJson,
  extractJsonComments,
  parseCommentedJson,
  stringifyCommentedJson,
  stripJsonComments,
} from "./commented-json"

describe("commented-json reader and writer", () => {
  it("parses // and /* */ comments, trailing commas, BOM, and URLs inside strings", () => {
    const raw = [
      "\uFEFF// File header comment",
      "/* Multi-line",
      "   explanation */",
      "{",
      '  // Property note',
      '  "endpoint": "https://example.org/api//v1/*keep*/",',
      '  "items": [',
      '    "alpha",',
      '    "beta", // trailing comma allowed',
      "  ],",
      "}",
    ].join("\n")

    const parsed = parseCommentedJson<{ endpoint: string; items: string[] }>(raw)
    expect(parsed).toEqual({
      endpoint: "https://example.org/api//v1/*keep*/",
      items: ["alpha", "beta"],
    })
  })

  it("preserves exact line numbers when stripping comments so syntax errors point to the right line", () => {
    const raw = "// line 1\n/* line 2\nline 3 */\n{\n  \"ok\": true\n}\n"
    const stripped = stripJsonComments(raw)
    expect(stripped.split("\n").length).toBe(raw.split("\n").length)
  })

  it("applies defaultHeader when no header exists, then preserves user header, property, item, and footer comments across updates", () => {
    const initial = stringifyCommentedJson(
      {
        version: 1,
        rules: [{ id: "alias::jan::*", kind: "alias", mention: "Jan" }],
      },
      {
        defaultHeader: [
          "People rules file",
          "Edit freely; comments are preserved.",
        ],
      },
    )
    expect(initial.startsWith("// People rules file\n// Edit freely; comments are preserved.\n{")).toBe(true)

    const userEdited = [
      "// Custom user header line",
      "{",
      "  // Schema version",
      '  "version": 1,',
      "  // Active mapping rules",
      '  "rules": [',
      "    // Jan in architecture notes means Jan Jansen",
      "    {",
      '      "id": "alias::jan::*",',
      '      "kind": "alias",',
      '      "mention": "Jan",',
      "    },",
      "  ],",
      "}",
      "// End of file note",
    ].join("\n")

    const extracted = extractJsonComments(userEdited)
    expect(extracted.header).toBe("// Custom user header line")
    expect(extracted.propertyComments.version).toBe("// Schema version")
    expect(extracted.propertyComments.rules).toBe("// Active mapping rules")
    expect(extracted.itemCommentsById["alias::jan::*"]).toBe(
      "// Jan in architecture notes means Jan Jansen",
    )
    expect(extracted.footer).toBe("// End of file note")

    const updated = stringifyCommentedJson(
      {
        version: 1,
        rules: [
          { id: "alias::jan::*", kind: "alias", mention: "Jan", targetSlug: "jan-jansen" },
          { id: "ignore::tbd::*", kind: "ignore", mention: "TBD" },
        ],
      },
      {
        defaultHeader: ["Default header ignored because user header exists"],
        existingText: userEdited,
      },
    )

    expect(updated).toContain("// Custom user header line\n{")
    expect(updated).toContain("  // Schema version\n  \"version\": 1,")
    expect(updated).toContain("  // Active mapping rules\n  \"rules\": [")
    expect(updated).toContain("    // Jan in architecture notes means Jan Jansen\n    {\n      \"id\": \"alias::jan::*\",")
    expect(updated).toContain("// End of file note\n")
    expect(parseCommentedJson(updated)).toEqual({
      version: 1,
      rules: [
        { id: "alias::jan::*", kind: "alias", mention: "Jan", targetSlug: "jan-jansen" },
        { id: "ignore::tbd::*", kind: "ignore", mention: "TBD" },
      ],
    })
  })

  it("prepends defaultHeader on raw JSON lacking a header while preserving existing comments when present", () => {
    const plain = '{\n  "version": 1\n}'
    const withDefault = ensureCommentHeaderOnRawJson(plain, ["Explains version"])
    expect(withDefault.formattedText).toBe('// Explains version\n{\n  "version": 1\n}\n')

    const alreadyCommented = '// My own header\n{\n  // inline\n  "version": 1,\n}\n'
    const kept = ensureCommentHeaderOnRawJson(alreadyCommented, ["Explains version"])
    expect(kept.formattedText).toBe(alreadyCommented)
  })
})
