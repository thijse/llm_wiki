import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), start: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/clip-watcher", () => ({ startClipWatcher: mocks.start }))

import { startClipWatcher } from "@/lib/clip-watcher-client"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue({ ok: true })
})

describe("clip-watcher-client", () => {
  it("lets the background worker pick up clips, never the window", async () => {
    await startClipWatcher()
    expect(mocks.workerCall).toHaveBeenCalledWith("clips.start")
    expect(mocks.start).not.toHaveBeenCalled()
  })
})
