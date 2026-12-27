import { describe, expect, it, vi } from "vitest"
import {
  importDroppedSourcePaths,
  subscribeToSourceDrops,
  type NativeDragDropEventSource,
  type NativeDragDropPayload,
} from "./source-drop-import"

type Handler = Parameters<NativeDragDropEventSource["onDragDropEvent"]>[0]

function fakeSource(registration: (handler: Handler) => Promise<() => void>) {
  let listener: Handler | undefined
  const source: NativeDragDropEventSource = {
    onDragDropEvent: vi.fn((handler: Handler) => {
      listener = handler
      return registration(handler)
    }),
  }
  const emit = (payload: NativeDragDropPayload) => listener?.({ payload })
  return { source, emit }
}

const pending = () => new Promise<() => void>(() => undefined)

describe("subscribeToSourceDrops", () => {
  it("turns active native events into hover state and dropped paths", async () => {
    const stop = vi.fn()
    const { source, emit } = fakeSource(() => Promise.resolve(stop))
    const onDraggingChange = vi.fn()
    const onDrop = vi.fn()
    const onError = vi.fn()

    const dispose = subscribeToSourceDrops(source, { isActive: () => true, onDraggingChange, onDrop, onError })
    emit({ type: "enter", paths: ["/tmp/a.md"] })
    emit({ type: "drop", paths: ["/tmp/a.md"] })

    expect(onDraggingChange).toHaveBeenNthCalledWith(1, true)
    expect(onDraggingChange).toHaveBeenNthCalledWith(2, false)
    expect(onDrop).toHaveBeenCalledWith(["/tmp/a.md"])
    expect(onError).not.toHaveBeenCalled()

    await Promise.resolve()
    dispose()
    expect(stop).toHaveBeenCalledOnce()
  })

  it("ignores native drag events while Sources is not the active view", () => {
    const { source, emit } = fakeSource(pending)
    const onDraggingChange = vi.fn()
    const onDrop = vi.fn()

    subscribeToSourceDrops(source, { isActive: () => false, onDraggingChange, onDrop, onError: vi.fn() })
    emit({ type: "drop", paths: ["/tmp/ignored.md"] })

    expect(onDraggingChange).not.toHaveBeenCalled()
    expect(onDrop).not.toHaveBeenCalled()
  })

  it("clears hover without dropping when the drag leaves", () => {
    const { source, emit } = fakeSource(pending)
    const onDraggingChange = vi.fn()
    const onDrop = vi.fn()

    subscribeToSourceDrops(source, { isActive: () => true, onDraggingChange, onDrop, onError: vi.fn() })
    emit({ type: "leave" })

    expect(onDraggingChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(onDrop).not.toHaveBeenCalled()
  })

  it("unsubscribes when disposed before registration finishes", async () => {
    let resolveRegistration: ((stop: () => void) => void) | undefined
    const stop = vi.fn()
    const { source, emit } = fakeSource(() => new Promise((resolve) => { resolveRegistration = resolve }))
    const onDrop = vi.fn()

    const dispose = subscribeToSourceDrops(source, { isActive: () => true, onDraggingChange: vi.fn(), onDrop, onError: vi.fn() })
    dispose()
    emit({ type: "drop", paths: ["/tmp/late.md"] })
    resolveRegistration?.(stop)
    await Promise.resolve()

    expect(onDrop).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledOnce()
  })

  it("reports a failed registration unless already disposed", async () => {
    const failure = new Error("registration failed")
    const onError = vi.fn()
    subscribeToSourceDrops(fakeSource(() => Promise.reject(failure)).source, {
      isActive: () => true, onDraggingChange: vi.fn(), onDrop: vi.fn(), onError,
    })
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(failure))

    let reject: ((error: unknown) => void) | undefined
    const lateError = vi.fn()
    const dispose = subscribeToSourceDrops(fakeSource(() => new Promise((_r, rej) => { reject = rej })).source, {
      isActive: () => true, onDraggingChange: vi.fn(), onDrop: vi.fn(), onError: lateError,
    })
    dispose()
    reject?.(new Error("late"))
    await Promise.resolve()
    expect(lateError).not.toHaveBeenCalled()
  })
})

describe("importDroppedSourcePaths", () => {
  it("sends files together and folders one by one, keeping absolute paths", async () => {
    const importFiles = vi.fn().mockResolvedValue("files")
    const importFolder = vi.fn().mockResolvedValue("folder")

    const result = await importDroppedSourcePaths(["/tmp/notes.md", "/tmp/reference"], {
      isDirectory: (path) => Promise.resolve(path.endsWith("reference")),
      importFiles,
      importFolder,
    })

    expect(importFiles).toHaveBeenCalledWith(["/tmp/notes.md"])
    expect(importFolder).toHaveBeenCalledWith("/tmp/reference")
    expect(result).toEqual({ results: ["files", "folder"], errors: [] })
  })

  it("reports failures per item and keeps going", async () => {
    const importFolder = vi.fn()
      .mockRejectedValueOnce(new Error("folder import failed"))
      .mockResolvedValueOnce("later")

    const result = await importDroppedSourcePaths(["/tmp/missing.md", "/tmp/broken", "/tmp/later"], {
      isDirectory: (path) => path.endsWith("missing.md") ? Promise.reject(new Error("not found")) : Promise.resolve(true),
      importFiles: vi.fn(),
      importFolder,
    })

    expect(result).toEqual({
      results: ["later"],
      errors: ["/tmp/missing.md: not found", "/tmp/broken: folder import failed"],
    })
  })
})
