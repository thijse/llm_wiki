import { beforeEach, describe, expect, it } from "vitest"
import { useWorkerStatusStore } from "@/stores/worker-status-store"
import type { WorkerStatus } from "@/commands/worker"

const status = (state: WorkerStatus["state"], enabled = true): WorkerStatus => ({
  enabled,
  state,
  generation: 1,
  lastError: null,
  workerVersion: null,
  nodeVersion: null,
})

beforeEach(() => {
  useWorkerStatusStore.setState({ status: null, downSince: null })
})

describe("worker status store", () => {
  it("remembers since when the worker is not ready, and forgets it once it runs", () => {
    const store = useWorkerStatusStore.getState()
    store.setStatus(status("starting"), 100)
    store.setStatus(status("restarting"), 200)
    expect(useWorkerStatusStore.getState().downSince).toBe(100)
    store.setStatus(status("ready"), 300)
    expect(useWorkerStatusStore.getState().downSince).toBeNull()
    store.setStatus(status("disabled", false), 400)
    expect(useWorkerStatusStore.getState().downSince).toBeNull()
  })
})
