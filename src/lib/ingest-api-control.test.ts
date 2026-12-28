import { beforeEach, describe, expect, it, vi } from "vitest"

const queue = vi.hoisted(() => ({
  projectId: "p1",
  paused: false,
  stayPausedOnResume: false,
  tasks: [] as Array<Record<string, unknown>>,
  requeued: 0,
}))

vi.mock("@/lib/ingest-queue", () => ({
  getQueue: () => queue.tasks,
  getQueueProjectId: () => queue.projectId,
  getQueueSummary: () => ({ pending: queue.tasks.length, paused: queue.paused }),
  isQueuePaused: () => queue.paused,
  pauseProcessing: () => {
    queue.paused = true
  },
  resumeProcessing: () => {
    if (!queue.stayPausedOnResume) queue.paused = false
  },
  retryAllFailedTasks: async () => queue.requeued,
}))

function task(id: number, status: string): Record<string, unknown> {
  return {
    id: `t${id}`,
    sourcePath: `raw/sources/${id}.md`,
    folderContext: "",
    status,
    error: null,
    retryCount: 0,
    addedAt: id,
    internalOnly: "not exposed",
  }
}

describe("handleIngestApiRequest", () => {
  beforeEach(() => {
    vi.resetModules()
    queue.projectId = "p1"
    queue.paused = false
    queue.stayPausedOnResume = false
    queue.tasks = []
    queue.requeued = 0
  })

  it("refuses a project that is not open in the app", async () => {
    const { handleIngestApiRequest } = await import("./ingest-api-control")
    queue.tasks = [task(1, "pending")]

    for (const action of ["status", "pause", "resume", "retry-failed"]) {
      expect(await handleIngestApiRequest(action, "p2")).toEqual({
        error: expect.stringContaining("open this project first"),
        status: 409,
      })
    }
    expect(queue.paused).toBe(false)
  })

  it("lists only unfinished tasks, capped, with the omitted count", async () => {
    const { handleIngestApiRequest, MAX_STATUS_TASKS } = await import("./ingest-api-control")
    queue.tasks = [
      task(0, "done"),
      ...Array.from({ length: MAX_STATUS_TASKS + 3 }, (_, i) => task(i + 1, i === 0 ? "failed" : "pending")),
    ]

    const result = await handleIngestApiRequest("status", "p1")
    const tasks = result.tasks as Array<Record<string, unknown>>

    expect(tasks).toHaveLength(MAX_STATUS_TASKS)
    expect(tasks[0]).toEqual({
      id: "t1",
      sourcePath: "raw/sources/1.md",
      folderContext: "",
      status: "failed",
      error: null,
      retryCount: 0,
      addedAt: 1,
    })
    expect(tasks.some((t) => t.status === "done")).toBe(false)
    expect(result.omittedTasks).toBe(3)
    expect(result.summary).toEqual({ pending: MAX_STATUS_TASKS + 4, paused: false })
  })

  it("reports zero omitted tasks for a short queue", async () => {
    const { handleIngestApiRequest } = await import("./ingest-api-control")
    queue.tasks = [task(1, "pending")]

    const result = await handleIngestApiRequest("status", "p1")

    expect(result.tasks).toHaveLength(1)
    expect(result.omittedTasks).toBe(0)
  })

  it("pauses and resumes, and says so honestly when the queue stays paused", async () => {
    const { handleIngestApiRequest } = await import("./ingest-api-control")

    expect(await handleIngestApiRequest("pause", "p1")).toMatchObject({ paused: true, summary: { paused: true } })
    expect(await handleIngestApiRequest("resume", "p1")).toMatchObject({ resumed: true, summary: { paused: false } })

    queue.paused = true
    queue.stayPausedOnResume = true
    expect(await handleIngestApiRequest("resume", "p1")).toMatchObject({ resumed: false, summary: { paused: true } })
  })

  it("returns the requeued count for retry-failed", async () => {
    const { handleIngestApiRequest } = await import("./ingest-api-control")
    queue.requeued = 4

    expect(await handleIngestApiRequest("retry-failed", "p1")).toMatchObject({ requeued: 4 })
  })

  it("rejects unknown actions with status 400", async () => {
    const { handleIngestApiRequest } = await import("./ingest-api-control")

    expect(await handleIngestApiRequest("delete-all", "p1")).toEqual({
      error: "Unknown ingest action: delete-all",
      status: 400,
    })
  })
})
