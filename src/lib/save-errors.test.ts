import { beforeEach, describe, expect, it, vi } from "vitest"
import { useActivityStore } from "@/stores/activity-store"
import { reportSaveError } from "./save-errors"

beforeEach(() => {
  useActivityStore.setState({ items: [] })
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
})

describe("reportSaveError", () => {
  it("adds a failed item with the error message to the Activity panel", () => {
    reportSaveError("the review list", new Error("disk full"))
    expect(useActivityStore.getState().items).toEqual([
      expect.objectContaining({ type: "save", status: "error", title: "Could not save the review list", detail: "disk full" }),
    ])
  })

  it("accepts errors that are not Error objects", () => {
    reportSaveError("the chat", "permission denied")
    expect(useActivityStore.getState().items[0]?.detail).toBe("permission denied")
  })
})
