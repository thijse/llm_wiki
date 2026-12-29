import { describe, expect, it } from "vitest"
import cases from "./shared-sdk-cases.json"
import {
  contentVersionHex,
  extractJsonComments,
  parseCommentedJson,
  slugify,
  stripOwnedSectionMarkers,
  upsertHeaderOwnedSection,
  upsertOwnedSection,
} from "./index"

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

  it("matches commentedJson cases", () => {
    for (const c of cases.commentedJson) {
      const parsed = parseCommentedJson<{ url: string; items: string[] }>(c.input)
      expect(parsed.url).toBe(c.expectedUrl)
      expect(parsed.items.length).toBe(c.expectedItemsCount)
      expect(extractJsonComments(c.input).header).toBe(c.expectedHeader)
    }
  })

  it("matches upsertHeaderOwnedSection cases", () => {
    for (const c of cases.upsertHeaderOwnedSection) {
      expect(
        upsertHeaderOwnedSection(c.existing, c.pluginId, c.sectionName, c.body, c.header),
      ).toBe(c.expected)
    }
  })

  it("matches stripOwnedSectionMarkers cases", () => {
    for (const c of cases.stripOwnedSectionMarkers) {
      expect(stripOwnedSectionMarkers(c.input)).toBe(c.expected)
    }
  })
})
