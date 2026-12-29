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

const applied = vi.hoisted(() => ({ calls: [] as unknown[], fail: "" }))
vi.mock("@/lib/change-service", () => ({
  applyProposedChange: async (_projectPath: string, change: unknown) => {
    if (applied.fail) throw new Error(applied.fail)
    applied.calls.push(change)
  },
}))

import { RpcPeer } from "@/rpc/peer"
import { createReviewService, registerReviewService } from "./review-service"

function connected(service: ReturnType<typeof createReviewService>) {
  const worker: RpcPeer = new RpcPeer({ send: (line) => queueMicrotask(() => app.receive(line)) })
  const app: RpcPeer = new RpcPeer({ send: (line) => queueMicrotask(() => worker.receive(line)) })
  registerReviewService(worker, service)
  return app
}

describe("applying a stored proposal", () => {
  const project = "C:/Wiki/Apply"
  const proposal = { path: "wiki/a.md", action: "write" as const, content: "# New", author: "plugin:x", reason: "r" }

  it("applies the stored change, not one sent by the caller, and resolves the item", async () => {
    applied.calls = []
    applied.fail = ""
    const service = createReviewService(() => {})
    const { items } = await service.apply(project, [
      { kind: "add", items: [{ type: "suggestion", title: "P1", description: "", options: [], proposedChange: proposal }] },
    ])
    const app = connected(service)
    const res = await app.request("reviews.applyProposal", { projectPath: project, id: items[0].id, proposedChange: { path: "wiki/evil.md" } })
    expect(res).toEqual({ applied: true, path: "wiki/a.md" })
    expect(applied.calls).toEqual([proposal])
    expect((await service.list(project))[0]).toMatchObject({ resolved: true, resolvedAction: "Applied" })

    await expect(app.request("reviews.applyProposal", { projectPath: project, id: items[0].id })).rejects.toThrow(/already resolved/)
    expect(applied.calls).toHaveLength(1)
  })

  it("refuses items without a proposal, and keeps the item open when applying fails", async () => {
    applied.calls = []
    const service = createReviewService(() => {})
    const { items } = await service.apply(project, [
      { kind: "add", items: [
        { type: "discussion", title: "D1", description: "", options: [] },
        { type: "suggestion", title: "P2", description: "", options: [], proposedChange: proposal },
      ] },
    ])
    const app = connected(service)
    const discussion = items.find((i) => i.title === "D1")
    const suggestion = items.find((i) => i.title === "P2")
    await expect(app.request("reviews.applyProposal", { projectPath: project, id: discussion?.id })).rejects.toThrow(/no proposed change/)
    await expect(app.request("reviews.applyProposal", { projectPath: project, id: "review-missing" })).rejects.toThrow(/no proposed change/)

    applied.fail = "Conflict: 'wiki/a.md' changed since it was read"
    await expect(app.request("reviews.applyProposal", { projectPath: project, id: suggestion?.id })).rejects.toThrow(/changed since/)
    applied.fail = ""
    expect((await service.list(project)).find((i) => i.title === "P2")?.resolved).toBe(false)
  })
})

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
