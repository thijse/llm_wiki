import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DuplicateDetectionOptions } from "@/lib/dedup-runner"

const detect = vi.hoisted(() => vi.fn())
vi.mock("@/lib/dedup-runner", () => ({ runDuplicateDetection: detect }))

import { startDuplicateScan } from "@/lib/dedup-scan"
import { canStopRun, stopRun } from "@/lib/window-runs"
import { useDedupScanStore } from "@/stores/dedup-scan-store"
import type { LlmConfig } from "@/stores/wiki-store"

const llm = {} as LlmConfig
const group = { slugs: ["cat", "cats"], reason: "plural", confidence: "high" }

beforeEach(() => {
  detect.mockReset()
  useDedupScanStore.setState({ projectPath: null, scanning: false, progress: null, error: null, completed: false, groups: [] })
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
    expect(canStopRun("run-1")).toBe(true)
    expect(stopRun("run-1")).toBe(true)
    await scan
    expect(useDedupScanStore.getState()).toMatchObject({ scanning: false, error: null })
    expect(canStopRun("run-1")).toBe(false)
  })
})
