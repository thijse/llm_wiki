import { describe, expect, it, vi } from "vitest"
import { createRepeatKeyStore, parseRepeatKey, REPEAT_KEY_TTL_MS, type SavedRepeatKey } from "@/lib/repeat-keys"
import { RpcErrorCode } from "@/rpc/peer"

function memoryStore(start = 1_000_000) {
  const files = new Map<string, SavedRepeatKey[]>()
  const clock = { now: start }
  const io = {
    load: vi.fn(async (projectPath: string) => files.get(projectPath) ?? null),
    save: vi.fn(async (projectPath: string, entries: SavedRepeatKey[]) => {
      files.set(projectPath, entries)
    }),
    now: () => clock.now,
  }
  return { io, files, clock, store: () => createRepeatKeyStore(io) }
}

describe("repeat-safe keys", () => {
  it("joins a retry while the work runs and returns the saved result afterwards", async () => {
    const { store } = memoryStore()
    const keys = store()
    let calls = 0
    let release: () => void = () => {}
    const work = () => {
      calls += 1
      return new Promise<{ runId: string }>((resolve) => {
        release = () => resolve({ runId: `run-${calls}` })
      })
    }
    const first = keys.runOnce("C:/W", "plugins.run:p", "k", work)
    await vi.waitFor(() => expect(calls).toBe(1))
    const retry = keys.runOnce("C:/W", "plugins.run:p", "k", work)
    release()
    await expect(first).resolves.toEqual({ runId: "run-1" })
    await expect(retry).resolves.toEqual({ runId: "run-1", repeated: true })
    await expect(keys.runOnce("C:/W", "plugins.run:p", "k", work)).resolves.toEqual({ runId: "run-1", repeated: true })
    expect(calls).toBe(1)
  })

  it("remembers a finished result after a restart, for a day only", async () => {
    const { store, clock } = memoryStore()
    let calls = 0
    const work = async () => ({ n: ++calls })
    await store().runOnce("C:/W", "s", "k", work)
    // A new store is a restarted worker: only the saved file is left.
    await expect(store().runOnce("C:/W", "s", "k", work)).resolves.toEqual({ n: 1, repeated: true })
    clock.now += REPEAT_KEY_TTL_MS + 1
    await expect(store().runOnce("C:/W", "s", "k", work)).resolves.toEqual({ n: 2 })
  })

  it("keeps keys apart per kind of work and per project, and runs without a key every time", async () => {
    const { store } = memoryStore()
    const keys = store()
    let calls = 0
    const work = async () => ++calls
    await keys.runOnce("C:/A", "plugins.run:x", "k", work)
    await keys.runOnce("C:/A", "plugins.run:y", "k", work)
    await keys.runOnce("C:/B", "plugins.run:x", "k", work)
    await keys.runOnce("C:/A", "plugins.run:x", undefined, work)
    await keys.runOnce("C:/A", "plugins.run:x", undefined, work)
    expect(calls).toBe(5)
  })

  it("does not keep a failure, so the retry runs again", async () => {
    const { store, io } = memoryStore()
    const keys = store()
    await expect(keys.runOnce("C:/W", "s", "k", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
    expect(io.save).not.toHaveBeenCalled()
    await expect(keys.runOnce("C:/W", "s", "k", async () => "ok")).resolves.toBe("ok")
  })

  it("does not keep a result the caller marks as unfinished (a stopped run)", async () => {
    const { store } = memoryStore()
    const keys = store()
    const keep = (r: { state: string }) => r.state === "done"
    await keys.runOnce("C:/W", "s", "k", async () => ({ state: "stopped" }), keep)
    await expect(keys.runOnce("C:/W", "s", "k", async () => ({ state: "done" }), keep)).resolves.toEqual({ state: "done" })
    await expect(keys.runOnce("C:/W", "s", "k", async () => ({ state: "other" }), keep)).resolves.toEqual({
      state: "done",
      repeated: true,
    })
  })

  it("still returns the result when the key cannot be saved", async () => {
    const { io } = memoryStore()
    io.save.mockRejectedValueOnce(new Error("disk full"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await expect(createRepeatKeyStore(io).runOnce("C:/W", "s", "k", async () => "ok")).resolves.toBe("ok")
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("refuses keys that are too long or not text", () => {
    expect(parseRepeatKey(undefined)).toBeUndefined()
    expect(parseRepeatKey("")).toBeUndefined()
    expect(parseRepeatKey("sync-2026-12-29")).toBe("sync-2026-12-29")
    // A bad key is the client's mistake: the API answers 400, not 500.
    expect(() => parseRepeatKey(42)).toThrow(expect.objectContaining({ code: RpcErrorCode.InvalidRequest }))
    expect(() => parseRepeatKey("x".repeat(201))).toThrow()
    expect(() => parseRepeatKey("a\nb")).toThrow()
  })
})
