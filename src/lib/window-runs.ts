/**
 * The app window's side of the run record. With the background worker off, the window owns the
 * runs (a ledger that saves them); with it on, the worker owns them and the window forwards the
 * changes of its own activities and shows the worker's list.
 */
import { createRunLedger, type RunLedger } from "@/lib/run-ledger"
import { createRunStops, type RunOp, type RunRecord } from "@/lib/runs"
import { useRunStore } from "@/stores/run-store"

export interface RunOwner {
  apply(ops: RunOp[]): Promise<void>
  list(projectPath: string): Promise<RunRecord[]>
  /** Stops a run that the owner runs; false when it does not run it. */
  stop(runId: string): Promise<boolean>
}

let owner: RunOwner | null = null
let ledger: RunLedger | null = null
/** Stop functions of the runs this window runs (lint, the duplicate scan, ingest with the worker off). */
export const windowRunStops = createRunStops()

/** Set when the background worker owns the runs. */
export function setRunOwner(next: RunOwner | null): void {
  owner = next
}

/** The window's own run ledger, created the first time it is needed. */
function windowLedger(): RunLedger {
  ledger ??= createRunLedger({
    // Imported at call time: tests mock the file commands that persist.ts uses.
    load: async (projectPath) => (await import("@/lib/persist")).loadRunsFile(projectPath),
    save: async (projectPath, runs) => (await import("@/lib/persist")).saveRunsFile(projectPath, runs),
    onChange: (run) => useRunStore.getState().upsert(run),
  })
  return ledger
}

/**
 * Records a change to a run. With the worker on, the window shows it at once and sends it to the worker;
 * otherwise the window's own ledger records it.
 */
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

/** The Stop button: stops the run here, or asks the background worker to. */
export async function stopRun(runId: string): Promise<boolean> {
  if (windowRunStops.stop(runId)) return true
  return owner ? owner.stop(runId) : false
}
