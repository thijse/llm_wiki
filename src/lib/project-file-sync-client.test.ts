import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  workerCall: vi.fn(),
  pushSettings: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  startAll: vi.fn(),
  stopAll: vi.fn(),
  rescan: vi.fn(),
  check: vi.fn(),
}))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))
vi.mock("@/lib/project-file-sync", () => ({
  startProjectFileSync: mocks.start,
  stopProjectFileSync: mocks.stop,
  startAllProjectFileSync: mocks.startAll,
  stopAllProjectFileSync: mocks.stopAll,
  rescanProjectFileSync: mocks.rescan,
  checkSourcesNow: mocks.check,
}))

import { setQueueMode } from "@/lib/ingest-queue-client"
import {
  checkSourcesNow,
  rescanProjectFileSync,
  startAllProjectFileSync,
  startProjectFileSync,
  stopAllProjectFileSync,
  stopProjectFileSync,
} from "@/lib/project-file-sync-client"
import { DEFAULT_SOURCE_WATCH_CONFIG } from "@/lib/source-watch-config"
import { useFileSyncStore } from "@/stores/file-sync-store"

const project = { id: "p", name: "P", path: "C:/Wiki/P" }
const config = DEFAULT_SOURCE_WATCH_CONFIG

beforeEach(() => {
  vi.clearAllMocks()
  mocks.order.length = 0
  mocks.pushSettings.mockImplementation(async () => {
    mocks.order.push("settings")
  })
  mocks.workerCall.mockImplementation(async (method: string) => {
    mocks.order.push(method)
    return method === "fileSync.rescan" ? ["raw/sources/a.md"] : { ok: true }
  })
  mocks.rescan.mockResolvedValue(["raw/sources/b.md"])
})

afterEach(() => {
  setQueueMode("local")
})

describe("project-file-sync-client", () => {
  it("runs change detection in the window while the background worker is off", async () => {
    await startProjectFileSync(project, config)
    await startAllProjectFileSync(project)
    await expect(rescanProjectFileSync(project, config)).resolves.toEqual(["raw/sources/b.md"])
    await checkSourcesNow(project)
    await stopAllProjectFileSync()
    await stopProjectFileSync()
    expect(mocks.start).toHaveBeenCalledWith(project, config)
    expect(mocks.startAll).toHaveBeenCalledWith(project)
    expect(mocks.rescan).toHaveBeenCalledWith(project, config)
    expect(mocks.check).toHaveBeenCalledWith(project)
    expect(mocks.stopAll).toHaveBeenCalled()
    expect(mocks.stop).toHaveBeenCalled()
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("hands it to the background worker while it is on, with the settings sent first", async () => {
    setQueueMode("worker")
    await startProjectFileSync({ ...project, extra: "not sent" } as typeof project, config)
    await startAllProjectFileSync(project)
    await expect(rescanProjectFileSync(project)).resolves.toEqual(["raw/sources/a.md"])
    await checkSourcesNow(project)
    expect(mocks.workerCall).toHaveBeenCalledWith("fileSync.start", { project }, expect.any(Number))
    expect(mocks.workerCall).toHaveBeenCalledWith("fileSync.startAll", { project }, undefined)
    expect(mocks.workerCall).toHaveBeenCalledWith("fileSync.rescan", { project }, expect.any(Number))
    expect(mocks.workerCall).toHaveBeenCalledWith("fileSync.check", { project }, expect.any(Number))
    expect(mocks.order).toEqual([
      "settings", "fileSync.start",
      "settings", "fileSync.startAll",
      "settings", "fileSync.rescan",
      "settings", "fileSync.check",
    ])
    expect(mocks.start).not.toHaveBeenCalled()
    expect(mocks.rescan).not.toHaveBeenCalled()
  })

  it("clears the window's list of file changes on stop even when the worker is down", async () => {
    setQueueMode("worker")
    useFileSyncStore.getState().setTasks([{ id: "t" } as never])
    mocks.workerCall.mockRejectedValue(new Error("The background worker is not running"))
    await expect(stopProjectFileSync()).rejects.toThrow(/not running/)
    expect(useFileSyncStore.getState().tasks).toEqual([])
  })
})
