import { beforeEach, describe, expect, it, vi } from "vitest"

const workerCall = vi.hoisted(() => vi.fn())
vi.mock("@/commands/worker", () => ({ workerCall, workerNotify: vi.fn(async () => {}) }))

import { startDuplicateScan } from "@/lib/dedup-scan"
import { applyWorkerEvent } from "@/lib/worker-events"
import { useDedupScanStore } from "@/stores/dedup-scan-store"

const group = { slugs: ["cat", "cats"], reason: "plural", confidence: "high" }

beforeEach(() => {
  workerCall.mockReset()
  useDedupScanStore.setState({ projectPath: null, scanning: false, progress: null, error: null, completed: false, groups: [] })
})

describe("startDuplicateScan", () => {
  it("lets the worker scan, shows its progress, and keeps the groups it returns", async () => {
    let answer: (value: unknown) => void = () => {}
    workerCall.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const scan = startDuplicateScan("C:/Wiki/P")
    await vi.waitFor(() => expect(workerCall).toHaveBeenCalledWith("dedup.scan", { projectPath: "C:/Wiki/P" }, expect.any(Number)))
    const progress = { stage: "scanning", completed: 2, total: 5 }
    applyWorkerEvent({ id: 1, topic: "dedup.progress", payload: { projectPath: "C:/Wiki/Other", progress: { ...progress, completed: 4 } } })
    applyWorkerEvent({ id: 2, topic: "dedup.progress", payload: { projectPath: "C:/Wiki/P", progress } })
    expect(useDedupScanStore.getState().progress).toEqual(progress)
    answer({ groups: [group], cancelled: false })
    await scan
    expect(useDedupScanStore.getState()).toMatchObject({
      projectPath: "C:/Wiki/P",
      scanning: false,
      completed: true,
      error: null,
      groups: [{ group, canonicalSlug: "cat", skipped: false }],
    })
  })

  it("shows no error when the worker's scan was stopped", async () => {
    workerCall.mockResolvedValue({ groups: [], cancelled: true })
    await startDuplicateScan("C:/Wiki/P")
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, completed: false, error: null })
  })

  it("keeps the error of a failed scan, and does not start a second scan while one runs", async () => {
    let finish: (value: unknown) => void = () => {}
    workerCall.mockReturnValueOnce(new Promise((_resolve, reject) => { finish = () => reject(new Error("model offline")) }))
    const first = startDuplicateScan("C:/Wiki/P")
    await vi.waitFor(() => expect(workerCall).toHaveBeenCalledTimes(1))
    await startDuplicateScan("C:/Wiki/P")
    expect(workerCall).toHaveBeenCalledTimes(1)
    finish(undefined)
    await first
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, completed: false, error: "model offline" })
  })
})
