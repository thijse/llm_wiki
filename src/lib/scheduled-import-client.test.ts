import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  workerCall: vi.fn(),
  saveScheduledImportConfig: vi.fn(),
}))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/project-store", () => ({ saveScheduledImportConfig: mocks.saveScheduledImportConfig }))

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
  mocks.saveScheduledImportConfig.mockResolvedValue(undefined)
  useWikiStore.setState({ project, scheduledImportConfig: config })
})

describe("scheduled-import-client", () => {
  it("hands the timer and the scans to the background worker", async () => {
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
  })

  it("sends the watched folder's filters with a scan to the background worker", async () => {
    const filters = { includeExtensions: ["md"], excludeExtensions: [], excludeDirs: [], excludeGlobs: [], maxFileSizeMb: 10 }
    await scanAndImport(project, "D:/Inbox", { filters })
    expect(mocks.workerCall).toHaveBeenCalledWith(
      "scheduledImport.scan",
      { project, importPath: "D:/Inbox", confirmRemovals: false, filters },
      expect.any(Number),
    )
  })

  it("saves the timer switch in the window (only the window writes settings) and restarts the timer", async () => {
    await expect(setScheduledImportEnabled(project, false)).resolves.toEqual({ ...config, enabled: false })
    expect(mocks.saveScheduledImportConfig).toHaveBeenCalledWith(project.path, { ...config, enabled: false })
    expect(useWikiStore.getState().scheduledImportConfig.enabled).toBe(false)
    expect(mocks.workerCall).toHaveBeenCalledWith("scheduledImport.start", { project, config: { ...config, enabled: false } })
  })
})
