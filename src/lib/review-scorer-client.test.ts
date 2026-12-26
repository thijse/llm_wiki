import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), pushSettings: vi.fn(), score: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))
vi.mock("@/lib/review-scorer", () => ({ scorePendingReviews: mocks.score }))

import { setQueueMode } from "@/lib/ingest-queue-client"
import type { ReviewItem } from "@/lib/review-items"
import { scoreReviews } from "./review-scorer-client"

const items = [{ id: "a" }, { id: "b" }] as ReviewItem[]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue(2)
  mocks.score.mockResolvedValue(1)
})

afterEach(() => {
  setQueueMode("local")
})

describe("scoreReviews", () => {
  it("scores in the window while the background worker is off", async () => {
    await expect(scoreReviews("C:/Wiki/P", items)).resolves.toBe(1)
    expect(mocks.score).toHaveBeenCalledWith("C:/Wiki/P", items)
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("lets the worker score the same items while it is on", async () => {
    setQueueMode("worker")
    await expect(scoreReviews("C:/Wiki/P", items)).resolves.toBe(2)
    expect(mocks.pushSettings).toHaveBeenCalled()
    expect(mocks.workerCall).toHaveBeenCalledWith("reviews.score", { projectPath: "C:/Wiki/P", ids: ["a", "b"] }, expect.any(Number))
    expect(mocks.score).not.toHaveBeenCalled()
  })
})
