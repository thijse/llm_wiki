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

/** Stores a queue snapshot sent by the worker and passes a copy of its tasks to every subscriber. */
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

/** Calls the queue function with this name in the background worker. */
function call<T>(name: string, args: unknown[] = [], timeoutMs?: number): Promise<T> {
  return workerCall<T>(`ingest.${name}`, { args }, timeoutMs)
}

/** Calls a worker queue function without waiting for it; a failure is only written to the console. */
function inBackground(name: string, args: unknown[] = []): void {
  call(name, args).catch((err: unknown) => console.error(`[Ingest Queue] ${name} failed in the background worker:`, err))
}

/** Asks the worker for the current queue and updates the local copy and its subscribers. */
export async function refreshQueueMirror(): Promise<void> {
  applyQueueSnapshot(await workerCall<QueueSnapshot>("ingest.snapshot"))
}

/** Registers a listener for queue changes and calls it right away with the current tasks. Returns a function that removes it. */
export function subscribeIngestQueue(listener: (tasks: readonly IngestTask[]) => void): () => void {
  listeners.add(listener)
  listener(mirror.tasks.map((task) => ({ ...task })))
  return () => listeners.delete(listener)
}

/** Returns the tasks from the last snapshot the worker sent. */
export function getQueue(): readonly IngestTask[] {
  return mirror.tasks
}

/** Returns the task counts and pause state from the last snapshot the worker sent. */
export function getQueueSummary(): QueueSummary {
  return mirror.summary
}

/** Returns the id of the project the queue belongs to, or an empty string before the first snapshot. */
export function getQueueProjectId(): string {
  return mirror.projectId
}

/** Tells whether the worker was running this task at the time of the last snapshot. */
export function hasActiveRun(taskId: string): boolean {
  return mirror.activeRunIds.includes(taskId)
}

/** Asks the worker to change how many ingest tasks may run at the same time. */
export function setIngestWorkerLimit(limit: number): void {
  inBackground("setIngestWorkerLimit", [limit])
}

/** Asks the worker to pause the queue at the user's request. */
export function pauseProcessing(): void {
  inBackground("pauseProcessing")
}

/** Asks the worker to continue a queue the user paused. */
export function resumeProcessing(): void {
  inBackground("resumeProcessing")
}

/** Asks the worker to forget the in-memory queue, for example when no project is open. */
export function clearQueueState(): void {
  inBackground("clearQueueState")
}

/** Has the worker load a project's saved queue and start on it, then refreshes the local copy. */
export async function restoreQueue(projectId: string, projectPath: string): Promise<void> {
  // The worker needs the open project's settings before it starts processing.
  await beforeWorkerRestore()
  await call<void>("restoreQueue", [projectId, projectPath], SLOW_CALL_MS)
  await refreshQueueMirror()
}

/** Has the worker stop the current project's queue and save it, for example before switching projects. */
export async function pauseQueue(): Promise<void> {
  await call<void>("pauseQueue", [], SLOW_CALL_MS)
}

/** Adds one source file to the queue and returns the task id. */
export async function enqueueIngest(projectId: string, sourcePath: string, folderContext = ""): Promise<string> {
  return call<string>("enqueueIngest", [projectId, sourcePath, folderContext])
}

/** Adds several source files to the open project's queue and returns their task ids. */
export async function enqueueBatch(
  projectId: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  return call<string[]>("enqueueBatch", [projectId, files], SLOW_CALL_MS)
}

/** Adds source files to the saved queue of a project that is not open, and returns their task ids. */
export async function enqueueInactiveProjectBatch(
  projectId: string,
  projectPath: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  return call<string[]>("enqueueInactiveProjectBatch", [projectId, projectPath, files], SLOW_CALL_MS)
}

/** Removes the queued tasks for these source files and returns how many were removed. */
export async function discardTasksForSources(sourcePaths: readonly string[]): Promise<number> {
  return call<number>("discardTasksForSources", [sourcePaths])
}

/** Removes tasks for these source files from the saved queue of a project that is not open. */
export async function discardInactiveProjectTasksForSources(
  ...args: Parameters<typeof queue.discardInactiveProjectTasksForSources>
): ReturnType<typeof queue.discardInactiveProjectTasksForSources> {
  return call<Awaited<ReturnType<typeof queue.discardInactiveProjectTasksForSources>>>(
    "discardInactiveProjectTasksForSources",
    args,
    SLOW_CALL_MS,
  )
}

/** Puts one failed or cancelled task back in the queue. */
export async function retryTask(taskId: string): Promise<void> {
  await call<void>("retryTask", [taskId])
}

/** Puts several tasks back in the queue and returns how many were retried. */
export async function retryTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("retryTasks", [taskIds])
}

/** Puts every failed task back in the queue and returns the count. */
export async function retryAllFailedTasks(): Promise<number> {
  return call<number>("retryAllFailedTasks")
}

/** Puts every failed or cancelled task back in the queue and returns the count. */
export async function retryAllStoppedTasks(): Promise<number> {
  return call<number>("retryAllStoppedTasks")
}

/** Moves a waiting task to another place in the queue order. */
export async function movePendingTask(
  ...args: Parameters<typeof queue.movePendingTask>
): ReturnType<typeof queue.movePendingTask> {
  return call<Awaited<ReturnType<typeof queue.movePendingTask>>>("movePendingTask", args)
}

/** Cancels one task, stopping it if it is running. */
export async function cancelTask(taskId: string): Promise<void> {
  await call<void>("cancelTask", [taskId])
}

/** Cancels several tasks and returns how many were cancelled. */
export async function cancelTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("cancelTasks", [taskIds])
}

/** Cancels every waiting and running task and returns the count. */
export async function cancelAllTasks(): Promise<number> {
  return call<number>("cancelAllTasks")
}

/** Empties the whole queue in the worker and returns how many tasks were removed. */
export async function clearAllTasks(): Promise<number> {
  return call<number>("clearAllTasks")
}

/** Removes one task from the queue; returns false when the worker did not remove it. */
export async function removeTask(taskId: string): Promise<boolean> {
  return call<boolean>("removeTask", [taskId])
}

/** Removes several tasks from the queue and returns how many were removed. */
export async function removeTasks(taskIds: readonly string[]): Promise<number> {
  return call<number>("removeTasks", [taskIds])
}

/** Removes finished tasks from the queue. */
export async function clearCompletedTasks(): Promise<void> {
  await call<void>("clearCompletedTasks")
}

/** Asks the worker to try again to save the queue file after a save failed. */
export async function retryQueuePersistence(): Promise<void> {
  await call<void>("retryQueuePersistence")
}
