import { describe, expect, it } from "vitest"
import { openDuplicateCount, reviewTabFor } from "@/components/review/review-page"
import type { GroupUiEntry } from "@/stores/dedup-scan-store"

function group(slug: string, skipped = false): GroupUiEntry {
  return { group: { slugs: [slug, `${slug}-2`], reason: "same", confidence: "high" } as unknown as GroupUiEntry["group"], canonicalSlug: slug, skipped }
}

describe("Review page tabs", () => {
  it("shows the people-review, triage-review, lint, and duplicates views as tabs, everything else as the review list", () => {
    expect(reviewTabFor("people-review")).toBe("people")
    expect(reviewTabFor("triage-review")).toBe("triage")
    expect(reviewTabFor("suggestions-review")).toBe("suggestions")
    expect(reviewTabFor("lint")).toBe("lint")
    expect(reviewTabFor("duplicates")).toBe("duplicates")
    expect(reviewTabFor("review")).toBe("review")
  })

  it("counts open duplicate groups of the open project only", () => {
    const groups = [group("a"), group("b", true), group("c")]
    expect(openDuplicateCount("C:/Wiki/P", groups, "C:/Wiki/P")).toBe(2)
    expect(openDuplicateCount("D:/Other", groups, "C:/Wiki/P")).toBe(0)
    expect(openDuplicateCount(null, groups, undefined)).toBe(0)
  })
})
