import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall, workerNotify: vi.fn(async () => {}) }))

import { runLintPass, stopLintPass } from "@/lib/lint-run"
import { useLintStore } from "@/stores/lint-store"

const finding = { type: "orphan", severity: "info", page: "cats", detail: "No page links here." }

beforeEach(() => {
  vi.clearAllMocks()
  useLintStore.getState().clearItems()
})

describe("runLintPass", () => {
  it("lets the worker run it and fills the lint store", async () => {
    mocks.workerCall.mockResolvedValue([finding])
    const config = { ignoreOrphan: false, ignoreNoOutlinks: true, ignorePages: ["index"] }
    await runLintPass("C:/Wiki/P", { config })
    expect(mocks.workerCall).toHaveBeenCalledWith("lint.run", { projectPath: "C:/Wiki/P", config }, expect.any(Number))
    expect(useLintStore.getState().items).toHaveLength(1)
    stopLintPass()
    expect(mocks.workerCall).toHaveBeenCalledWith("lint.stop")
  })

  it("leaves the store empty when the pass was stopped", async () => {
    mocks.workerCall.mockResolvedValue(null)
    await expect(runLintPass("C:/Wiki/P")).resolves.toBeNull()
    expect(useLintStore.getState().items).toHaveLength(0)
  })
})
