/**
 * Shared window state (a zustand store) for the background worker's latest status, and since when it
 * has not been ready, so the window can warn when the worker stays down.
 */
import { create } from "zustand"
import type { WorkerStatus } from "@/commands/worker"

interface WorkerStatusState {
  /** Null until the window has asked the background worker for its status. */
  status: WorkerStatus | null
  /** When the worker stopped being ready (milliseconds), while it is not ready. */
  downSince: number | null
  setStatus: (status: WorkerStatus, now?: number) => void
}

export const useWorkerStatusStore = create<WorkerStatusState>((set) => ({
  status: null,
  downSince: null,
  setStatus: (status, now = Date.now()) =>
    set((state) => ({
      status,
      downSince: status.state === "ready" ? null : state.downSince ?? now,
    })),
}))
