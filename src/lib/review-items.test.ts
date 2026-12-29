import { describe, expect, it } from "vitest"
import { applyReviewOp, applyReviewOps, reviewIdFor, type NewReviewItem, type ReviewItem } from "@/lib/review-items"

function newItem(title: string, extra: Partial<NewReviewItem> = {}): NewReviewItem {
  return { type: "confirm", title, description: "", options: [], ...extra }
}

function stored(title: string, extra: Partial<ReviewItem> = {}): ReviewItem {
  return { ...newItem(title), id: reviewIdFor({ type: "confirm", title }), resolved: false, createdAt: 1, ...extra }
}

describe("applyReviewOp", () => {
  it("adds new items with a stable id and merges a repeated one into the existing item", () => {
    const first = applyReviewOp([], { kind: "add", items: [newItem("A", { affectedPages: ["a.md"] })] }, 5)
    expect(first.items).toEqual([{ ...newItem("A", { affectedPages: ["a.md"] }), id: reviewIdFor(newItem("A")), resolved: false, createdAt: 5 }])
    const resolved = applyReviewOp(first.items, { kind: "resolve", ids: [first.items[0].id], action: "Done" }).items
    const again = applyReviewOp(resolved, { kind: "add", items: [newItem("A", { affectedPages: ["b.md"] })] }, 9)
    expect(again.items).toHaveLength(1)
    expect(again.items[0]).toMatchObject({ resolved: true, resolvedAction: "Done", createdAt: 5, affectedPages: ["a.md", "b.md"] })
  })

  it("replaces the proposed change of an open item, but keeps the one a resolved item was decided on", () => {
    const proposal = (content: string) => ({ path: "wiki/a.md", action: "write" as const, content, author: "plugin:x", reason: "r" })
    const first = applyReviewOp([], { kind: "add", items: [newItem("P", { proposedChange: proposal("v1") })] }).items
    const newer = applyReviewOp(first, { kind: "add", items: [newItem("P", { proposedChange: proposal("v2") })] }).items
    expect(newer[0].proposedChange?.content).toBe("v2")
    const withoutProposal = applyReviewOp(newer, { kind: "add", items: [newItem("P")] }).items
    expect(withoutProposal[0].proposedChange?.content).toBe("v2")
    const resolved = applyReviewOp(newer, { kind: "resolve", ids: [newer[0].id], action: "Applied" }).items
    const late = applyReviewOp(resolved, { kind: "add", items: [newItem("P", { proposedChange: proposal("v3") })] }).items
    expect(late[0].proposedChange?.content).toBe("v2")
  })

  it("resolves, reports unknown ids, and keeps the old action when none is given", () => {
    const items = [stored("A", { resolved: true, resolvedAction: "Earlier" }), stored("B")]
    const result = applyReviewOp(items, { kind: "resolve", ids: [items[0].id, items[1].id, "review-unknown"] })
    expect(result.notFound).toEqual(["review-unknown"])
    expect(result.items[0]).toMatchObject({ resolved: true, resolvedAction: "Earlier" })
    expect(result.items[1].resolved).toBe(true)
  })

  it("unresolves and drops the action", () => {
    const items = [stored("A", { resolved: true, resolvedAction: "Done" })]
    const result = applyReviewOp(items, { kind: "unresolve", ids: [items[0].id] })
    expect(result.items[0].resolved).toBe(false)
    expect("resolvedAction" in result.items[0]).toBe(false)
  })

  it("dismisses items and clears resolved ones", () => {
    const items = [stored("A"), stored("B", { resolved: true }), stored("C")]
    expect(applyReviewOp(items, { kind: "dismiss", ids: [items[0].id] }).items.map((i) => i.title)).toEqual(["B", "C"])
    expect(applyReviewOp(items, { kind: "clearResolved" }).items.map((i) => i.title)).toEqual(["A", "C"])
  })

  it("sets AI scores only on items without one", () => {
    const items = [stored("A"), stored("B", { aiScore: 10, aiTier: "drop", aiReason: "old" })]
    const scores = items.map((item) => ({ id: item.id, score: 90, tier: "keep" as const, reason: "new" }))
    const result = applyReviewOp(items, { kind: "setAiScores", scores })
    expect(result.items[0]).toMatchObject({ aiScore: 90, aiTier: "keep" })
    expect(result.items[1]).toMatchObject({ aiScore: 10, aiTier: "drop" })
  })

  it("prunes deleted pages, given relative or absolute, and drops items left without pages", () => {
    const items = [
      stored("Orphan", { affectedPages: ["entities/a.md"] }),
      stored("Survivor", { affectedPages: ["wiki/entities/a.md", "entities/b.md"] }),
      stored("General"),
    ]
    const result = applyReviewOp(items, { kind: "prunePages", projectPath: "C:/Wiki/P", deletedPaths: ["c:/wiki/p/wiki/entities/a.md"] })
    expect(result.items.map((i) => [i.title, i.affectedPages])).toEqual([
      ["Survivor", ["entities/b.md"]],
      ["General", undefined],
    ])
  })

  it("reports no change and returns the same list when nothing matched", () => {
    const items = [stored("A")]
    const result = applyReviewOp(items, { kind: "dismiss", ids: ["review-unknown"] })
    expect(result.changed).toBe(false)
    expect(result.items).toBe(items)
  })
})

describe("applyReviewOps", () => {
  it("applies the operations in order and collects unknown ids", () => {
    const result = applyReviewOps([], [
      { kind: "add", items: [newItem("A"), newItem("B")] },
      { kind: "resolve", ids: [reviewIdFor(newItem("A")), "review-x"], action: "Done" },
      { kind: "clearResolved" },
    ])
    expect(result.items.map((i) => i.title)).toEqual(["B"])
    expect(result.notFound).toEqual(["review-x"])
    expect(result.changed).toBe(true)
  })
})
