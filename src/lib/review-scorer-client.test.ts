import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), pushSettings: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))

import type { ReviewItem } from "@/lib/review-items"
import { scoreReviews } from "./review-scorer-client"

const items = [{ id: "a" }, { id: "b" }] as ReviewItem[]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue(2)
})

describe("scoreReviews", () => {
  it("lets the worker score the items, with the settings sent first", async () => {
    await expect(scoreReviews("C:/Wiki/P", items)).resolves.toBe(2)
    expect(mocks.pushSettings).toHaveBeenCalled()
    expect(mocks.workerCall).toHaveBeenCalledWith("reviews.score", { projectPath: "C:/Wiki/P", ids: ["a", "b"] }, expect.any(Number))
  })
})
