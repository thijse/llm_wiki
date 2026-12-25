import { describe, expect, it, vi } from "vitest"
import type { ReviewItem } from "@/lib/review-items"

const files = vi.hoisted(() => new Map<string, ReviewItem[]>())
vi.mock("@/lib/persist", () => ({
  loadReviewItems: async (projectPath: string) => files.get(projectPath.toLowerCase()) ?? [],
  saveReviewItems: async (projectPath: string, items: ReviewItem[]) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    files.set(projectPath.toLowerCase(), items)
  },
}))

import { createReviewService } from "./review-service"

describe("worker review service", () => {
  it("lists a project's reviews after the changes already asked for", async () => {
    const published: string[] = []
    const service = createReviewService((topic) => published.push(topic))
    const added = service.apply("C:/Wiki/P", [
      { kind: "add", items: [{ type: "missing-page", title: "Missing page: Foo", description: "", options: [] }] },
    ])
    const listed = await service.list("C:/Wiki/P")
    await added
    expect(listed.map((item) => item.title)).toEqual(["Missing page: Foo"])
    expect(published).toEqual(["reviews.changed"])

    const id = listed[0].id
    const resolved = service.apply("c:/wiki/p", [{ kind: "resolve", ids: [id], action: "auto-resolved" }])
    expect((await service.list("C:/Wiki/P"))[0]).toMatchObject({ resolved: true, resolvedAction: "auto-resolved" })
    await resolved
  })
})
