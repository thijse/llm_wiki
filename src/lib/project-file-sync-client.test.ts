import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  workerCall: vi.fn(),
  pushSettings: vi.fn(),
}))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))

import {
  checkSourcesNow,
  rescanProjectFileSync,
  startAllProjectFileSync,
  startProjectFileSync,
  stopProjectFileSync,
} from "@/lib/project-file-sync-client"
import { useFileSyncStore } from "@/stores/file-sync-store"

const project = { id: "p", name: "P", path: "C:/Wiki/P" }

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
})

describe("project-file-sync-client", () => {
  it("hands change detection to the background worker, with the settings sent first", async () => {
    await startProjectFileSync({ ...project, extra: "not sent" } as typeof project)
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
  })

  it("clears the window's list of file changes on stop even when the worker is down", async () => {
    useFileSyncStore.getState().setTasks([{ id: "t" } as never])
    mocks.workerCall.mockRejectedValue(new Error("The background worker is not running"))
    await expect(stopProjectFileSync()).rejects.toThrow(/not running/)
    expect(useFileSyncStore.getState().tasks).toEqual([])
  })
})
