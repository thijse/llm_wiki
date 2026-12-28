import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  workerCall: vi.fn(),
  saveScheduledImportConfig: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  scan: vi.fn(),
}))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/project-store", () => ({ saveScheduledImportConfig: mocks.saveScheduledImportConfig }))
vi.mock("@/lib/scheduled-import", () => ({
  startScheduledImport: mocks.start,
  stopScheduledImport: mocks.stop,
  scanAndImport: mocks.scan,
}))

import { setQueueMode } from "@/lib/ingest-queue-client"
import {
  scanAndImport,
  setScheduledImportEnabled,
  startScheduledImport,
  stopScheduledImport,
} from "@/lib/scheduled-import-client"
import { useWikiStore } from "@/stores/wiki-store"

const project = { id: "p", name: "P", path: "C:/Wiki/P" }
const config = { enabled: true, path: "D:/Inbox", interval: 30, lastScan: 5 }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue({ heldRemovals: 2 })
  mocks.scan.mockResolvedValue({ heldRemovals: 1 })
  mocks.saveScheduledImportConfig.mockResolvedValue(undefined)
  useWikiStore.setState({ project, scheduledImportConfig: config })
})

afterEach(() => {
  setQueueMode("local")
})

describe("scheduled-import-client", () => {
  it("runs the watched folder in the window while the background worker is off", async () => {
    await startScheduledImport(project, config)
    await stopScheduledImport()
    await expect(scanAndImport(project, "D:/Inbox", { confirmRemovals: true })).resolves.toEqual({ heldRemovals: 1 })
    expect(mocks.start).toHaveBeenCalledWith(project, config)
    expect(mocks.stop).toHaveBeenCalled()
    expect(mocks.scan).toHaveBeenCalledWith(project, "D:/Inbox", { confirmRemovals: true })
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("hands the timer and the scans to the background worker while it is on", async () => {
    setQueueMode("worker")
    await startScheduledImport({ ...project, extra: "not sent" } as typeof project, config)
    await stopScheduledImport()
    await expect(scanAndImport(project, "D:/Inbox")).resolves.toEqual({ heldRemovals: 2 })
    expect(mocks.workerCall).toHaveBeenCalledWith("scheduledImport.start", { project, config })
    expect(mocks.workerCall).toHaveBeenCalledWith("scheduledImport.stop")
    expect(mocks.workerCall).toHaveBeenCalledWith(
      "scheduledImport.scan",
      { project, importPath: "D:/Inbox", confirmRemovals: false },
      expect.any(Number),
    )
    expect(mocks.start).not.toHaveBeenCalled()
    expect(mocks.scan).not.toHaveBeenCalled()
  })

  it("sends the watched folder's filters with a scan to the background worker", async () => {
    setQueueMode("worker")
    const filters = { includeExtensions: ["md"], excludeExtensions: [], excludeDirs: [], excludeGlobs: [], maxFileSizeMb: 10 }
    await scanAndImport(project, "D:/Inbox", { filters })
    expect(mocks.workerCall).toHaveBeenCalledWith(
      "scheduledImport.scan",
      { project, importPath: "D:/Inbox", confirmRemovals: false, filters },
      expect.any(Number),
    )
  })

  it("saves the timer switch in the window (only the window writes settings) and restarts the timer", async () => {
    setQueueMode("worker")
    await expect(setScheduledImportEnabled(project, false)).resolves.toEqual({ ...config, enabled: false })
    expect(mocks.saveScheduledImportConfig).toHaveBeenCalledWith(project.path, { ...config, enabled: false })
    expect(useWikiStore.getState().scheduledImportConfig.enabled).toBe(false)
    expect(mocks.workerCall).toHaveBeenCalledWith("scheduledImport.start", { project, config: { ...config, enabled: false } })
  })
})
