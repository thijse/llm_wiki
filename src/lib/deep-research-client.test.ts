import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), pushSettings: vi.fn(), startQueue: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall, workerNotify: vi.fn(async () => {}) }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))
vi.mock("@/lib/deep-research", () => ({ startResearchQueue: mocks.startQueue }))

import { clearResearch, queueResearch, queueResearchBatch } from "@/lib/deep-research-client"
import { setQueueMode } from "@/lib/ingest-queue-client"
import { applyWorkerEvent } from "@/lib/worker-events"
import { useResearchStore } from "@/stores/research-store"
import type { LlmConfig, SearchApiConfig } from "@/stores/wiki-store"

const llm = {} as LlmConfig
const search = {} as SearchApiConfig

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pushSettings.mockResolvedValue(undefined)
  mocks.workerCall.mockResolvedValue({ ok: true })
  useResearchStore.setState({ tasks: [], panelOpen: false })
})

afterEach(() => {
  vi.useRealTimers()
  setQueueMode("local")
})

describe("deep research client", () => {
  it("keeps the tasks in the window and runs them here while the background worker is off", () => {
    vi.useFakeTimers()
    const id = queueResearch("C:/Wiki/P", "Solar sails", llm, search, ["solar sail physics"], "review-1")
    expect(useResearchStore.getState()).toMatchObject({
      panelOpen: true,
      tasks: [{ id, topic: "Solar sails", searchQueries: ["solar sail physics"], sourceReviewId: "review-1", status: "queued" }],
    })
    vi.advanceTimersByTime(60)
    expect(mocks.startQueue).toHaveBeenCalledWith("C:/Wiki/P", llm, search)
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("hands the new tasks to the worker while it is on, and shows its progress", async () => {
    setQueueMode("worker")
    const [first, second] = queueResearchBatch("C:/Wiki/P", [{ topic: " A " }, { topic: "  " }, { topic: "B" }], llm, search)
    await vi.waitFor(() => expect(mocks.workerCall).toHaveBeenCalled())
    const [method, params] = mocks.workerCall.mock.calls[0] as [string, { projectPath: string; tasks: Array<{ id: string; topic: string }> }]
    expect(method).toBe("research.queue")
    expect(params.tasks.map((t) => [t.id, t.topic])).toEqual([[first, "A"], [second, "B"]])
    expect(mocks.pushSettings).toHaveBeenCalled()
    expect(mocks.startQueue).not.toHaveBeenCalled()

    applyWorkerEvent({ id: 1, topic: "research.task", payload: { task: { ...params.tasks[0], status: "synthesizing", synthesis: "Partial" } } })
    expect(useResearchStore.getState().tasks[0]).toMatchObject({ status: "synthesizing", synthesis: "Partial" })
  })

  it("marks the tasks as failed when the worker can't take them", async () => {
    setQueueMode("worker")
    mocks.workerCall.mockRejectedValue(new Error("The background worker is not running"))
    queueResearch("C:/Wiki/P", "Topic", llm, search)
    await vi.waitFor(() => expect(useResearchStore.getState().tasks[0].status).toBe("error"))
    expect(useResearchStore.getState().tasks[0].error).toMatch(/not running/)
  })

  it("tells the worker to forget its tasks on a project switch", async () => {
    await clearResearch()
    expect(mocks.workerCall).not.toHaveBeenCalled()
    setQueueMode("worker")
    await clearResearch()
    expect(mocks.workerCall).toHaveBeenCalledWith("research.clear")
  })
})
