import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const workerCall = vi.hoisted(() => vi.fn())
vi.mock("@/commands/worker", () => ({ workerCall, workerNotify: vi.fn(async () => {}) }))

import { enqueueMerge, getQueue, getQueueSummary, pauseQueue } from "@/lib/dedup-queue-client"
import { setQueueMode } from "@/lib/ingest-queue-client"
import { applyWorkerEvent } from "@/lib/worker-events"

const group = { slugs: ["cat", "cats"], reason: "plural", confidence: "high" as const }
const task = { id: "t1", projectId: "p1", group, canonicalSlug: "cat", status: "pending", addedAt: 1, error: null, retryCount: 0 }
const summary = { pending: 1, processing: 0, failed: 0, total: 1, restoredBacklogWaiting: false }

beforeEach(() => {
  workerCall.mockReset()
  setQueueMode("worker")
})

afterEach(() => {
  setQueueMode("local")
})

describe("duplicate merge queue with the background worker on", () => {
  it("sends a merge to the worker and shows the worker's queue", async () => {
    workerCall.mockImplementation(async (method: string) =>
      method === "dedupQueue.snapshot" ? { tasks: [task], summary } : "t1",
    )
    await expect(enqueueMerge("p1", group, "cat")).resolves.toBe("t1")
    expect(workerCall).toHaveBeenCalledWith("dedupQueue.enqueueMerge", { args: ["p1", group, "cat"] }, undefined)
    expect(getQueue()).toEqual([task])
    expect(getQueueSummary()).toEqual(summary)
  })

  it("follows the worker's change events, and empties the copy on a project switch", async () => {
    applyWorkerEvent({ id: 1, topic: "dedupQueue.changed", payload: { tasks: [{ ...task, status: "processing" }], summary } })
    expect(getQueue()[0].status).toBe("processing")
    workerCall.mockResolvedValue(undefined)
    await pauseQueue()
    expect(workerCall).toHaveBeenCalledWith("dedupQueue.pauseQueue", { args: [] }, expect.any(Number))
    expect(getQueue()).toEqual([])
  })
})
