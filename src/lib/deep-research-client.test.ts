import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), pushSettings: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall, workerNotify: vi.fn(async () => {}) }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))

import { clearResearch, queueResearch, queueResearchBatch } from "@/lib/deep-research-client"
import { applyWorkerEvent } from "@/lib/worker-events"
import { useResearchStore } from "@/stores/research-store"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pushSettings.mockResolvedValue(undefined)
  mocks.workerCall.mockResolvedValue({ ok: true })
  useResearchStore.setState({ tasks: [], panelOpen: false })
})

describe("deep research client", () => {
  it("keeps the tasks in the window for the research panel", async () => {
    const id = queueResearch("C:/Wiki/P", "Solar sails", ["solar sail physics"], "review-1")
    expect(useResearchStore.getState()).toMatchObject({
      panelOpen: true,
      tasks: [{ id, topic: "Solar sails", searchQueries: ["solar sail physics"], sourceReviewId: "review-1", status: "queued" }],
    })
    await vi.waitFor(() => expect(mocks.workerCall).toHaveBeenCalledWith("research.queue", expect.anything()))
  })

  it("hands the new tasks to the worker and shows its progress", async () => {
    const [first, second] = queueResearchBatch("C:/Wiki/P", [{ topic: " A " }, { topic: "  " }, { topic: "B" }])
    await vi.waitFor(() => expect(mocks.workerCall).toHaveBeenCalled())
    const [method, params] = mocks.workerCall.mock.calls[0] as [string, { projectPath: string; tasks: Array<{ id: string; topic: string }> }]
    expect(method).toBe("research.queue")
    expect(params.tasks.map((t) => [t.id, t.topic])).toEqual([[first, "A"], [second, "B"]])
    expect(mocks.pushSettings).toHaveBeenCalled()

    applyWorkerEvent({ id: 1, topic: "research.task", payload: { task: { ...params.tasks[0], status: "synthesizing", synthesis: "Partial" } } })
    expect(useResearchStore.getState().tasks[0]).toMatchObject({ status: "synthesizing", synthesis: "Partial" })
  })

  it("marks the tasks as failed when the worker can't take them", async () => {
    mocks.workerCall.mockRejectedValue(new Error("The background worker is not running"))
    queueResearch("C:/Wiki/P", "Topic")
    await vi.waitFor(() => expect(useResearchStore.getState().tasks[0].status).toBe("error"))
    expect(useResearchStore.getState().tasks[0].error).toMatch(/not running/)
  })

  it("tells the worker to forget its tasks on a project switch", async () => {
    await clearResearch()
    expect(mocks.workerCall).toHaveBeenCalledWith("research.clear")
  })
})
