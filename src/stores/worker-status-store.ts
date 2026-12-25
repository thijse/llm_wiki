import { create } from "zustand"
import type { WorkerStatus } from "@/commands/worker"

interface WorkerStatusState {
  /** Null while the background worker is off or the app runs without it. */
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
      downSince: status.state === "ready" || !status.enabled ? null : state.downSince ?? now,
    })),
}))
