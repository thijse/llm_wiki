import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), lintPass: vi.fn(), stop: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall, workerNotify: vi.fn(async () => {}) }))
vi.mock("@/lib/lint-pass", () => ({ lintPass: mocks.lintPass, stopLintPass: mocks.stop }))

import { setQueueMode } from "@/lib/ingest-queue-client"
import { runLintPass, stopLintPass } from "@/lib/lint-run"
import { useLintStore } from "@/stores/lint-store"

const finding = { type: "orphan", severity: "info", page: "cats", detail: "No page links here." }

beforeEach(() => {
  vi.clearAllMocks()
  useLintStore.getState().clearItems()
})

afterEach(() => {
  setQueueMode("local")
})

describe("runLintPass", () => {
  it("runs in the window while the background worker is off and fills the lint store", async () => {
    mocks.lintPass.mockResolvedValue([finding])
    await expect(runLintPass("C:/Wiki/P", { semantic: true })).resolves.toEqual([finding])
    expect(mocks.lintPass).toHaveBeenCalledWith("C:/Wiki/P", { semantic: true })
    expect(useLintStore.getState().items).toHaveLength(1)
    stopLintPass()
    expect(mocks.stop).toHaveBeenCalled()
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("lets the worker run it while it is on, and still fills the lint store", async () => {
    setQueueMode("worker")
    mocks.workerCall.mockResolvedValue([finding])
    const config = { ignoreOrphan: false, ignoreNoOutlinks: true, ignorePages: ["index"] }
    await runLintPass("C:/Wiki/P", { config })
    expect(mocks.workerCall).toHaveBeenCalledWith("lint.run", { projectPath: "C:/Wiki/P", config }, expect.any(Number))
    expect(useLintStore.getState().items).toHaveLength(1)
    stopLintPass()
    expect(mocks.workerCall).toHaveBeenCalledWith("lint.stop")
    expect(mocks.lintPass).not.toHaveBeenCalled()
  })

  it("leaves the store empty when the pass was stopped", async () => {
    setQueueMode("worker")
    mocks.workerCall.mockResolvedValue(null)
    await expect(runLintPass("C:/Wiki/P")).resolves.toBeNull()
    expect(useLintStore.getState().items).toHaveLength(0)
  })
})
