import { describe, expect, it, vi } from "vitest"
import { RpcError, RpcErrorCode, type RpcPeer } from "@/rpc/peer"
import { parseSubmittedChanges, assertSafeProjectRelPath } from "@/lib/service-requests"

const calls = vi.hoisted(() => ({
  changes: [] as unknown[],
  sources: [] as unknown[],
  status: [] as unknown[],
}))
vi.mock("@/lib/change-service", () => ({
  submitChangeset: async (options: unknown) => {
    calls.changes.push(options)
    return [{ path: "wiki/a.md", outcome: "proposed" }]
  },
}))
vi.mock("@/lib/source-submission", () => ({
  submitSourceBatch: async (options: unknown) => {
    calls.sources.push(options)
    return { receipts: [], deletedPaths: [], heldDeletions: [], warnings: [] }
  },
  getSourceSubmissionStatus: async (options: unknown) => {
    calls.status.push(options)
    return { path: "raw/sources/x.md", accepted: true }
  },
}))
vi.mock("@/lib/platform-services", () => ({
  getWikiReadiness: async (_projectPath: string, paths: string[]) => ({ pages: paths, allReady: true }),
}))

import { registerContentService } from "./content-service"

function fakePeer() {
  const handlers = new Map<string, (params: unknown) => unknown>()
  const peer = { handle: (method: string, fn: (params: unknown) => unknown) => handlers.set(method, fn) }
  registerContentService(peer as unknown as RpcPeer)
  return (method: string, params: unknown) => Promise.resolve(handlers.get(method)?.(params))
}

describe("content service for outside programs", () => {
  it("submits changes as the API author", async () => {
    const call = fakePeer()
    await call("changes.submit", {
      projectPath: "C:/Wiki/P",
      author: "api:my-agent",
      defaultMode: "propose",
      changes: [{ path: "wiki/a.md", content: "x", reason: "Fix a typo" }],
    })
    expect(calls.changes[0]).toMatchObject({
      author: "api:my-agent",
      defaultMode: "propose",
      changes: [{ path: "wiki/a.md", action: "write", reason: "Fix a typo" }],
    })
  })

  it("refuses authors that are not API authors", async () => {
    const call = fakePeer()
    await expect(
      call("changes.submit", { projectPath: "C:/Wiki/P", author: "user", changes: [] }),
    ).rejects.toMatchObject({ code: RpcErrorCode.InvalidRequest })
  })

  it("keeps each client's sources apart and records the API author", async () => {
    const call = fakePeer()
    await call("sources.submit", {
      projectPath: "C:/Wiki/P",
      author: "api:mail-sync",
      records: [{ id: "m1", title: "Mail", content: "Hello" }],
      listingMode: "full",
      completeListing: true,
    })
    expect(calls.sources[0]).toMatchObject({
      importerId: "api-mail-sync",
      author: "api:mail-sync",
      listingMode: "full",
      completeListing: true,
    })
    await call("sources.status", { projectPath: "C:/Wiki/P", author: "api:mail-sync", path: "m1" })
    expect(calls.status[0]).toMatchObject({ importerId: "api-mail-sync", pathOrId: "m1" })
  })

  it("checks readiness paths", async () => {
    const call = fakePeer()
    await expect(call("wiki.readiness", { projectPath: "C:/Wiki/P", paths: ["/wiki/a.md"] })).resolves.toEqual({
      pages: ["wiki/a.md"],
      allReady: true,
    })
    await expect(
      call("wiki.readiness", { projectPath: "C:/Wiki/P", paths: ["wiki/../secrets.md"] }),
    ).rejects.toBeInstanceOf(RpcError)
  })
})

describe("shared request parsing", () => {
  it("rejects bad changes as invalid requests", () => {
    expect(() => parseSubmittedChanges("nope")).toThrow(RpcError)
    expect(() => parseSubmittedChanges([{ path: "wiki/a.md", reason: " " }])).toThrow(/non-empty reason/)
    expect(() => assertSafeProjectRelPath("C:/Windows/x.md")).toThrow(/Unsafe/)
    expect(() => assertSafeProjectRelPath(".llm-wiki/state.json")).toThrow(/Unsafe/)
    expect(() => assertSafeProjectRelPath("notes/x.md")).toThrow(/outside/)
  })

  it("turns every change into a proposal for propose-only callers", () => {
    const changes = parseSubmittedChanges(
      [
        { path: "wiki/a.md", reason: "r", mode: "apply" },
        { path: "wiki/b.md", reason: "r", mode: "discussion" },
      ],
      true,
    )
    expect(changes.map((c) => c.mode)).toEqual(["propose", "discussion"])
  })
})
