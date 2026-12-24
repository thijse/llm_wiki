/**
 * The app window's side of the run record. With the background worker off, the window owns the
 * runs (a ledger that saves them); with it on, the worker owns them and the window forwards the
 * changes of its own activities and shows the worker's list.
 */
import { createRunLedger, type RunLedger } from "@/lib/run-ledger"
import type { RunOp, RunRecord } from "@/lib/runs"
import { useRunStore } from "@/stores/run-store"

export interface RunOwner {
  apply(ops: RunOp[]): Promise<void>
  list(projectPath: string): Promise<RunRecord[]>
}

let owner: RunOwner | null = null
let ledger: RunLedger | null = null
const aborts = new Map<string, AbortController>()

/** Set when the background worker owns the runs. */
export function setRunOwner(next: RunOwner | null): void {
  owner = next
}

function windowLedger(): RunLedger {
  ledger ??= createRunLedger({
    // Imported at call time: tests mock the file commands that persist.ts uses.
    load: async (projectPath) => (await import("@/lib/persist")).loadRunsFile(projectPath),
    save: async (projectPath, runs) => (await import("@/lib/persist")).saveRunsFile(projectPath, runs),
    onChange: (run) => useRunStore.getState().upsert(run),
  })
  return ledger
}

export function applyRunOpInWindow(op: RunOp): void {
  if (owner) {
    useRunStore.getState().apply(op)
    owner.apply([op]).catch((err: unknown) => console.warn("[runs] The background worker did not take a run change:", err))
    return
  }
  windowLedger().apply(op)
}

/** Fills the store with a project's runs (call when the project opens). */
export async function loadProjectRuns(projectPath: string): Promise<void> {
  const runs = owner ? await owner.list(projectPath) : await windowLedger().list(projectPath)
  useRunStore.getState().setProjectRuns(projectPath, runs)
}

/** Lets the Stop button end a run that the window started. */
export function registerRunAbort(runId: string, controller: AbortController): () => void {
  aborts.set(runId, controller)
  return () => {
    if (aborts.get(runId) === controller) aborts.delete(runId)
  }
}

export function canStopRun(runId: string): boolean {
  return aborts.has(runId)
}

export function stopRun(runId: string): boolean {
  const controller = aborts.get(runId)
  if (!controller) return false
  controller.abort()
  return true
}
