import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DuplicateDetectionOptions } from "@/lib/dedup-runner"

const detect = vi.hoisted(() => vi.fn())
const workerCall = vi.hoisted(() => vi.fn())
vi.mock("@/lib/dedup-runner", () => ({ runDuplicateDetection: detect }))
vi.mock("@/commands/worker", () => ({ workerCall, workerNotify: vi.fn(async () => {}) }))

import { startDuplicateScan } from "@/lib/dedup-scan"
import { setQueueMode } from "@/lib/ingest-queue-client"
import { applyWorkerEvent } from "@/lib/worker-events"
import { stopRun, windowRunStops } from "@/lib/window-runs"
import { useDedupScanStore } from "@/stores/dedup-scan-store"
import type { LlmConfig } from "@/stores/wiki-store"

const llm = {} as LlmConfig
const group = { slugs: ["cat", "cats"], reason: "plural", confidence: "high" }

beforeEach(() => {
  detect.mockReset()
  workerCall.mockReset()
  setQueueMode("local")
  useDedupScanStore.setState({ projectPath: null, scanning: false, progress: null, error: null, completed: false, groups: [] })
})

describe("startDuplicateScan with the background worker on", () => {
  it("lets the worker scan, shows its progress, and keeps the groups it returns", async () => {
    setQueueMode("worker")
    let answer: (value: unknown) => void = () => {}
    workerCall.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const scan = startDuplicateScan("C:/Wiki/P", llm)
    await vi.waitFor(() => expect(workerCall).toHaveBeenCalledWith("dedup.scan", { projectPath: "C:/Wiki/P" }, expect.any(Number)))
    const progress = { stage: "scanning", completed: 2, total: 5 }
    applyWorkerEvent({ id: 1, topic: "dedup.progress", payload: { projectPath: "C:/Wiki/Other", progress: { ...progress, completed: 4 } } })
    applyWorkerEvent({ id: 2, topic: "dedup.progress", payload: { projectPath: "C:/Wiki/P", progress } })
    expect(useDedupScanStore.getState().progress).toEqual(progress)
    answer({ groups: [group], cancelled: false })
    await scan
    expect(useDedupScanStore.getState()).toMatchObject({ completed: true, groups: [{ canonicalSlug: "cat" }] })
    expect(detect).not.toHaveBeenCalled()
  })

  it("shows no error when the worker's scan was stopped", async () => {
    setQueueMode("worker")
    workerCall.mockResolvedValue({ groups: [], cancelled: true })
    await startDuplicateScan("C:/Wiki/P", llm)
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, completed: false, error: null })
  })
})

describe("startDuplicateScan", () => {
  it("puts the groups it finds in the store, with the first name as the page to keep", async () => {
    detect.mockResolvedValue([group])
    await startDuplicateScan("C:/Wiki/P", llm)
    expect(useDedupScanStore.getState()).toMatchObject({
      projectPath: "C:/Wiki/P",
      scanning: false,
      completed: true,
      error: null,
      groups: [{ group, canonicalSlug: "cat", skipped: false }],
    })
  })

  it("keeps the error of a failed scan, and does not start a second scan while one runs", async () => {
    let finish: (value: unknown) => void = () => {}
    detect.mockReturnValueOnce(new Promise((_resolve, reject) => { finish = () => reject(new Error("model offline")) }))
    const first = startDuplicateScan("C:/Wiki/P", llm)
    await startDuplicateScan("C:/Wiki/P", llm)
    expect(detect).toHaveBeenCalledTimes(1)
    finish(undefined)
    await first
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, completed: false, error: "model offline" })
  })

  it("can be stopped through its run, and a stopped scan shows no error", async () => {
    detect.mockImplementation((_path: string, _llm: LlmConfig, options: DuplicateDetectionOptions) => {
      options.onRun?.("run-1")
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")))
      })
    })
    const scan = startDuplicateScan("C:/Wiki/P", llm)
    expect(windowRunStops.has("run-1")).toBe(true)
    await expect(stopRun("run-1")).resolves.toBe(true)
    await scan
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, error: null })
  })
})
