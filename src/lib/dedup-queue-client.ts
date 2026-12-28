/**
 * The app window's way to the duplicate merge queue (dedup-queue.ts), which runs in the background
 * worker; the window keeps a copy of the worker's queue for the Duplicates tab.
 */
import { workerCall } from "@/commands/worker"
import type { DuplicateGroup } from "@/lib/dedup"
import type { DedupQueueSummary, DedupTask } from "@/lib/dedup-queue"

export type { DedupQueueSummary, DedupTask } from "@/lib/dedup-queue"
export { groupKey } from "@/lib/dedup-queue"

export interface DedupQueueSnapshot {
  tasks: DedupTask[]
  summary: DedupQueueSummary
}

const EMPTY: DedupQueueSnapshot = {
  tasks: [],
  summary: { pending: 0, processing: 0, failed: 0, total: 0, restoredBacklogWaiting: false },
}

/** Restoring or saving the queue on a project switch can take longer than a normal call. */
const SLOW_CALL_MS = 120_000

let mirror: DedupQueueSnapshot = EMPTY

function call<T>(name: string, args: unknown[] = [], timeoutMs?: number): Promise<T> {
  return workerCall<T>(`dedupQueue.${name}`, { args }, timeoutMs)
}

/** A snapshot from the worker (event dedupQueue.changed). */
export function applyDedupQueueSnapshot(snapshot: DedupQueueSnapshot): void {
  mirror = snapshot
}

async function refresh(): Promise<void> {
  applyDedupQueueSnapshot(await workerCall<DedupQueueSnapshot>("dedupQueue.snapshot"))
}

export function getQueue(): readonly DedupTask[] {
  return mirror.tasks
}

export function getQueueSummary(): DedupQueueSummary {
  return mirror.summary
}

export async function enqueueMerge(projectId: string, group: DuplicateGroup, canonicalSlug: string): Promise<string> {
  const id = await call<string>("enqueueMerge", [projectId, group, canonicalSlug])
  await refresh()
  return id
}

export async function retryTask(taskId: string): Promise<void> {
  await call("retryTask", [taskId])
  await refresh()
}

export async function cancelTask(taskId: string): Promise<void> {
  await call("cancelTask", [taskId])
  await refresh()
}

export async function resumeProcessing(): Promise<void> {
  await call("resumeProcessing")
  await refresh()
}

export async function restoreQueue(projectId: string, projectPath: string): Promise<void> {
  await call("restoreQueue", [projectId, projectPath], SLOW_CALL_MS)
  await refresh()
}

export async function pauseQueue(): Promise<void> {
  await call("pauseQueue", [], SLOW_CALL_MS)
  applyDedupQueueSnapshot(EMPTY)
}
