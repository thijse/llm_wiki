/**
 * The app window's way to the duplicate merge queue (dedup-queue.ts): in the background worker when
 * it is on, with a copy of the worker's queue for the Duplicates tab; otherwise here, as before.
 */
import { workerCall } from "@/commands/worker"
import type { DuplicateGroup } from "@/lib/dedup"
import * as local from "@/lib/dedup-queue"
import type { DedupQueueSummary, DedupTask } from "@/lib/dedup-queue"
import { queueMode } from "@/lib/ingest-queue-client"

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

const inWorker = () => queueMode() === "worker"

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
  return inWorker() ? mirror.tasks : local.getQueue()
}

export function getQueueSummary(): DedupQueueSummary {
  return inWorker() ? mirror.summary : local.getQueueSummary()
}

export async function enqueueMerge(projectId: string, group: DuplicateGroup, canonicalSlug: string): Promise<string> {
  if (!inWorker()) return local.enqueueMerge(projectId, group, canonicalSlug)
  const id = await call<string>("enqueueMerge", [projectId, group, canonicalSlug])
  await refresh()
  return id
}

export async function retryTask(taskId: string): Promise<void> {
  if (!inWorker()) return local.retryTask(taskId)
  await call("retryTask", [taskId])
  await refresh()
}

export async function cancelTask(taskId: string): Promise<void> {
  if (!inWorker()) return local.cancelTask(taskId)
  await call("cancelTask", [taskId])
  await refresh()
}

export async function resumeProcessing(): Promise<void> {
  if (!inWorker()) return local.resumeProcessing()
  await call("resumeProcessing")
  await refresh()
}

export async function restoreQueue(projectId: string, projectPath: string): Promise<void> {
  if (!inWorker()) return local.restoreQueue(projectId, projectPath)
  await call("restoreQueue", [projectId, projectPath], SLOW_CALL_MS)
  await refresh()
}

export async function pauseQueue(): Promise<void> {
  if (!inWorker()) return local.pauseQueue()
  await call("pauseQueue", [], SLOW_CALL_MS)
  applyDedupQueueSnapshot(EMPTY)
}
