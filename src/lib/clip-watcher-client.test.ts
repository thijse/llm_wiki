import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), start: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/clip-watcher", () => ({ startClipWatcher: mocks.start }))

import { startClipWatcher } from "@/lib/clip-watcher-client"
import { setQueueMode } from "@/lib/ingest-queue-client"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue({ ok: true })
})

afterEach(() => {
  setQueueMode("local")
})

describe("clip-watcher-client", () => {
  it("picks up clips in the window while the background worker is off", async () => {
    await startClipWatcher()
    expect(mocks.start).toHaveBeenCalled()
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("lets the background worker pick them up while it is on", async () => {
    setQueueMode("worker")
    await startClipWatcher()
    expect(mocks.workerCall).toHaveBeenCalledWith("clips.start")
    expect(mocks.start).not.toHaveBeenCalled()
  })
})
