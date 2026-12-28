/**
 * The ingest queue as the app window sees it. The background worker owns the queue: calls go to
 * it, and a mirror fed by its `ingest.queue` events answers the synchronous questions.
 */
import type { IngestTask, getQueueSummary as queueSummaryOf } from "@/lib/ingest-queue"
import type * as queue from "@/lib/ingest-queue"
import { workerCall } from "@/commands/worker"

export type { IngestTask }
export { retainQueuedSelection } from "@/lib/ingest-queue-selection"

export type QueueSummary = ReturnType<typeof queueSummaryOf>

export interface QueueSnapshot {
  projectId: string
  tasks: IngestTask[]
  summary: QueueSummary
  activeRunIds: string[]
}

const EMPTY_SUMMARY: QueueSummary = {
  pending: 0,
  processing: 0,
  failed: 0,
  cancelled: 0,
  completed: 0,
  total: 0,
  paused: false,
  userPaused: false,
  blockedOnLlmConfig: false,
  persistenceError: null,
}

/** Restoring a large queue or saving it while pausing can take longer than a normal call. */
const SLOW_CALL_MS = 120_000

let beforeWorkerRestore: () => Promise<void> = async () => {}
let mirror: QueueSnapshot = { projectId: "", tasks: [], summary: EMPTY_SUMMARY, activeRunIds: [] }
const listeners = new Set<(tasks: readonly IngestTask[]) => void>()

/** Runs before the worker restores a queue: it needs the open project's settings first. */
export function setBeforeRestore(fn: () => Promise<void>): void {
  beforeWorkerRestore = fn
}

export function applyQueueSnapshot(snapshot: QueueSnapshot): void {
  mirror = snapshot
  for (const listener of listeners) {
    try {
      listener(snapshot.tasks.map((task) => ({ ...task })))
    } catch (err) {
      console.warn("[Ingest Queue] Queue subscriber failed:", err)
    }
  }
}

function call<T>(name: string, args: unknown[] = [], timeoutMs?: number): Promise<T> {
  return workerCall<T>(`ingest.${name}`, { args }, timeoutMs)
}

function inBackground(name: string, args: unknown[] = []): void {
  call(name, args).catch((err: unknown) => console.error(`[Ingest Queue] ${name} failed in the background worker:`, err))
}

export async function refreshQueueMirror(): Promise<void> {
  applyQueueSnapshot(await workerCall<QueueSnapshot>("ingest.snapshot"))
}

export function subscribeIngestQueue(listener: (tasks: readonly IngestTask[]) => void): () => void {
  listeners.add(listener)
  listener(mirror.tasks.map((task) => ({ ...task })))
  return () => listeners.delete(listener)
}

export function getQueue(): readonly IngestTask[] {
  return mirror.tasks
}

export function getQueueSummary(): QueueSummary {
  return mirror.summary
}

export function getQueueProjectId(): string {
  return mirror.projectId
}

export function hasActiveRun(taskId: string): boolean {
  return mirror.activeRunIds.includes(taskId)
}

export function setIngestWorkerLimit(limit: number): void {
  inBackground("setIngestWorkerLimit", [limit])
}

export function pauseProcessing(): void {
  inBackground("pauseProcessing")
}

export function resumeProcessing(): void {
  inBackground("resumeProcessing")
}

export function clearQueueState(): void {
  inBackground("clearQueueState")
}

export async function restoreQueue(projectId: string, projectPath: string): Promise<void> {
  // The worker needs the open project's settings before it starts processing.
  await beforeWorkerRestore()
  await call<void>("restoreQueue", [projectId, projectPath], SLOW_CALL_MS)
  await refreshQueueMirror()
}

export async function pauseQueue(): Promise<void> {
  await call<void>("pauseQueue", [], SLOW_CALL_MS)
}

export async function enqueueIngest(projectId: string, sourcePath: string, folderContext = ""): Promise<string> {
  return call<string>("enqueueIngest", [projectId, sourcePath, folderContext])
}

export async function enqueueBatch(
  projectId: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  return call<string[]>("enqueueBatch", [projectId, files], SLOW_CALL_MS)
}

export async function enqueueInactiveProjectBatch(
  projectId: string,
  projectPath: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  return call<string[]>("enqueueInactiveProjectBatch", [projectId, projectPath, files], SLOW_CALL_MS)
}

export async function discardTasksForSources(sourcePaths: readonly string[]): Promise<number> {
  return call<number>("discardTasksForSources", [sourcePaths])
}

export async function discardInactiveProjectTasksForSources(
  ...args: Parameters<typeof queue.discardInactiveProjectTasksForSources>
): ReturnType<typeof queue.discardInactiveProjectTasksForSources> {
  return call<Awaited<ReturnType<typeof queue.discardInactiveProjectTasksForSources>>>(
    "discardInactiveProjectTasksForSources",
    args,
    SLOW_CALL_MS,
  )
}

export async function retryTask(taskId: string): Promise<void> {
  await call<void>("retryTask", [taskId])
}

export async function retryTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("retryTasks", [taskIds])
}

export async function retryAllFailedTasks(): Promise<number> {
  return call<number>("retryAllFailedTasks")
}

export async function retryAllStoppedTasks(): Promise<number> {
  return call<number>("retryAllStoppedTasks")
}

export async function movePendingTask(
  ...args: Parameters<typeof queue.movePendingTask>
): ReturnType<typeof queue.movePendingTask> {
  return call<Awaited<ReturnType<typeof queue.movePendingTask>>>("movePendingTask", args)
}

export async function cancelTask(taskId: string): Promise<void> {
  await call<void>("cancelTask", [taskId])
}

export async function cancelTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("cancelTasks", [taskIds])
}

export async function cancelAllTasks(): Promise<number> {
  return call<number>("cancelAllTasks")
}

export async function clearAllTasks(): Promise<number> {
  return call<number>("clearAllTasks")
}

export async function removeTask(taskId: string): Promise<boolean> {
  return call<boolean>("removeTask", [taskId])
}

export async function removeTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("removeTasks", [taskIds])
}

export async function clearCompletedTasks(): Promise<void> {
  await call<void>("clearCompletedTasks")
}

export async function retryQueuePersistence(): Promise<void> {
  await call<void>("retryQueuePersistence")
}
