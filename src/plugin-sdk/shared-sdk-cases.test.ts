import { describe, expect, it } from "vitest"
import cases from "./shared-sdk-cases.json"
import { contentVersionHex, slugify, upsertOwnedSection } from "./index"

describe("shared cross-language plugin SDK test cases (TypeScript)", () => {
  it("matches slugify cases", () => {
    for (const c of cases.slugify) {
      expect(slugify(c.input)).toBe(c.expected)
    }
  })

  it("matches SHA-256 16-byte contentVersionHex cases", async () => {
    for (const c of cases.versionHex) {
      expect(await contentVersionHex(c.input)).toBe(c.expected)
    }
  })

  it("matches upsertOwnedSection cases", () => {
    for (const c of cases.upsertOwnedSection) {
      expect(
        upsertOwnedSection(c.existing, c.pluginId, c.sectionName, c.body, c.header),
      ).toBe(c.expected)
    }
  })
})
