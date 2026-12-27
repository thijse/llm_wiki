import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const workerCall = vi.hoisted(() => vi.fn())
const fsMocks = vi.hoisted(() => ({ readFile: vi.fn(), listDirectory: vi.fn(async () => []) }))
vi.mock("@/commands/worker", () => ({
  workerCall,
  workerNotify: vi.fn(async () => {}),
}))
vi.mock("@/commands/fs", () => fsMocks)

import {
  applyQueueSnapshot,
  clearAllTasks,
  enqueueBatch,
  getQueue,
  getQueueSummary,
  hasActiveRun,
  pauseProcessing,
  restoreQueue,
  setQueueMode,
  subscribeIngestQueue,
  type IngestTask,
  type QueueSnapshot,
} from "./ingest-queue-client"
import { applyWorkerEvent } from "./worker-events"
import { useActivityStore } from "@/stores/activity-store"
import { useFileSyncStore } from "@/stores/file-sync-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"

const task: IngestTask = {
  id: "t1",
  projectId: "p1",
  sourcePath: "raw/sources/a.md",
  folderContext: "",
  status: "processing",
  addedAt: 1,
  error: null,
  retryCount: 0,
}

const snapshot: QueueSnapshot = {
  projectId: "p1",
  tasks: [task],
  summary: { ...getQueueSummary(), processing: 1, total: 1 },
  activeRunIds: ["t1"],
}

beforeEach(() => {
  workerCall.mockReset()
  workerCall.mockResolvedValue(undefined)
  setQueueMode("worker")
})

afterEach(() => {
  setQueueMode("local")
  useActivityStore.setState({ items: [] })
  useReviewStore.setState({ items: [] })
  useWikiStore.setState({ project: null })
})

describe("ingest queue client in worker mode", () => {
  it("answers synchronous questions from the mirror and notifies subscribers", () => {
    const seen: number[] = []
    const unsubscribe = subscribeIngestQueue((tasks) => seen.push(tasks.length))
    applyQueueSnapshot(snapshot)
    unsubscribe()
    expect(seen).toEqual([0, 1])
    expect(getQueue()).toEqual([task])
    expect(getQueueSummary().processing).toBe(1)
    expect(hasActiveRun("t1")).toBe(true)
    expect(hasActiveRun("other")).toBe(false)
  })

  it("sends queue calls to the worker", async () => {
    workerCall.mockResolvedValueOnce(["id-1"])
    const files = [{ sourcePath: "raw/sources/a.md", folderContext: "" }]
    await expect(enqueueBatch("p1", files)).resolves.toEqual(["id-1"])
    expect(workerCall).toHaveBeenCalledWith("ingest.enqueueBatch", { args: ["p1", files] }, expect.any(Number))
    pauseProcessing()
    expect(workerCall).toHaveBeenCalledWith("ingest.pauseProcessing", { args: [] }, undefined)
  })

  it("clears the whole queue in the worker", async () => {
    workerCall.mockResolvedValueOnce(3)
    await expect(clearAllTasks()).resolves.toBe(3)
    expect(workerCall).toHaveBeenCalledWith("ingest.clearAllTasks", { args: [] }, undefined)
  })

  it("only calls queue methods that the worker offers", async () => {
    const { INGEST_QUEUE_METHODS } = await import("@/worker/ingest-service")
    const source = readFileSync(resolve(__dirname, "ingest-queue-client.ts"), "utf8")
    const called = [...source.matchAll(/\bcall<[^>]*>\("(\w+)"/g)].map((m) => m[1])
    expect(called.length).toBeGreaterThan(10)
    expect(called.filter((name) => !INGEST_QUEUE_METHODS.includes(name))).toEqual([])
  })

  it("restores the queue in the worker and refreshes the mirror", async () => {
    workerCall.mockImplementation(async (method: string) => (method === "ingest.snapshot" ? snapshot : undefined))
    await restoreQueue("p1", "C:/Wiki/P")
    expect(workerCall.mock.calls.map((call) => call[0])).toEqual(["ingest.restoreQueue", "ingest.snapshot"])
    expect(getQueue()).toEqual([task])
  })
})

describe("applyWorkerEvent", () => {
  it("mirrors worker activity in the activity store, also when an event repeats", () => {
    const item = { id: "w-activity-1", type: "ingest", title: "a.md", status: "running", detail: "", filesWritten: [], createdAt: 1 }
    applyWorkerEvent({ id: 1, topic: "activity.upsert", payload: { item } })
    applyWorkerEvent({ id: 2, topic: "activity.upsert", payload: { item: { ...item, status: "done" } } })
    expect(useActivityStore.getState().items).toEqual([{ ...item, status: "done" }])
  })

  it("takes the worker's review list for the open project only", () => {
    useWikiStore.setState({ project: { id: "p1", name: "P", path: "C:/Wiki/P" } })
    const review = { id: "x", type: "confirm", title: "Check this", description: "", options: [], resolved: false, createdAt: 1 }
    applyWorkerEvent({ id: 3, topic: "reviews.changed", payload: { projectPath: "D:/Other", items: [review] } })
    expect(useReviewStore.getState().items).toHaveLength(0)
    applyWorkerEvent({ id: 4, topic: "reviews.changed", payload: { projectPath: "C:/Wiki/P", items: [review] } })
    applyWorkerEvent({ id: 5, topic: "reviews.changed", payload: { projectPath: "C:/Wiki/P", items: [review] } })
    expect(useReviewStore.getState().items).toHaveLength(1)
  })

  it("feeds queue events to the client's mirror", () => {
    applyWorkerEvent({ id: 6, topic: "ingest.queue", payload: snapshot })
    expect(getQueue()).toEqual([task])
  })

  it("leaves the review sweep to the worker when the worker's queue drains", async () => {
    useWikiStore.setState({ project: { id: "p1", name: "P", path: "C:/Wiki/P" } })
    const review = { id: "x", type: "missing-page", title: "Missing page: Foo", description: "", options: [], resolved: false, createdAt: 1 }
    useReviewStore.setState({ items: [review] as never })
    fsMocks.listDirectory.mockResolvedValue([{ name: "foo.md", path: "C:/Wiki/P/wiki/foo.md", is_dir: false }] as never)
    applyWorkerEvent({ id: 12, topic: "ingest.drained", payload: { projectPath: "C:/Wiki/P" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fsMocks.listDirectory).not.toHaveBeenCalled()
    expect(useReviewStore.getState().items[0].resolved).toBe(false)
  })

  it("shows the worker's file watcher status in the window", () => {
    const change = { id: "c1", projectId: "p1", path: "raw/sources/a.md", kind: "created" }
    applyWorkerEvent({ id: 7, topic: "fileSync.state", payload: { running: true, lastError: null } })
    applyWorkerEvent({ id: 8, topic: "fileSync.state", payload: { tasks: [change] } })
    expect(useFileSyncStore.getState()).toMatchObject({ running: true, tasks: [change] })
    applyWorkerEvent({ id: 9, topic: "fileSync.state", payload: { clear: true } })
    expect(useFileSyncStore.getState()).toMatchObject({ running: false, tasks: [], lastError: null })
  })

  it("reloads the open file when the worker reports that it changed", async () => {
    useWikiStore.setState({
      project: { id: "p1", name: "P", path: "C:/Wiki/P" },
      selectedFile: "C:/Wiki/P/wiki/notes.md",
      fileContent: "old",
    })
    fsMocks.readFile.mockResolvedValue("new")
    applyWorkerEvent({ id: 10, topic: "files.changed", payload: { projectPath: "C:/Wiki/P", paths: ["wiki/other.md"] } })
    await vi.waitFor(() => expect(fsMocks.listDirectory).toHaveBeenCalled())
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    applyWorkerEvent({ id: 11, topic: "files.changed", payload: { projectPath: "C:/Wiki/P", paths: ["wiki/notes.md"] } })
    await vi.waitFor(() => expect(useWikiStore.getState().fileContent).toBe("new"))
    expect(fsMocks.readFile).toHaveBeenCalledWith("C:/Wiki/P/wiki/notes.md")
  })
})
