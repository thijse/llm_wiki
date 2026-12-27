/**
 * The ingest queue as the app window sees it. With the background worker turned on, the worker
 * owns the queue: calls go to it, and a mirror fed by its `ingest.queue` events answers the
 * synchronous questions. Otherwise everything goes to the local queue, as before.
 * Exactly one of the two drives the queue; the mode is chosen once at start-up.
 */
import * as local from "@/lib/ingest-queue"
import type { IngestTask } from "@/lib/ingest-queue"
import { workerCall } from "@/commands/worker"

export type { IngestTask }

export function retainQueuedSelection(selected: Set<string>, tasks: readonly IngestTask[]): Set<string> {
  return local.retainQueuedSelection(selected, tasks)
}

export type QueueSummary = ReturnType<typeof local.getQueueSummary>

export interface QueueSnapshot {
  projectId: string
  tasks: IngestTask[]
  summary: QueueSummary
  activeRunIds: string[]
}

type QueueMode = "local" | "worker"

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

let mode: QueueMode = "local"
let beforeWorkerRestore: () => Promise<void> = async () => {}
let mirror: QueueSnapshot = { projectId: "", tasks: [], summary: EMPTY_SUMMARY, activeRunIds: [] }
const listeners = new Set<(tasks: readonly IngestTask[]) => void>()

export function setQueueMode(next: QueueMode, options: { beforeRestore?: () => Promise<void> } = {}): void {
  mode = next
  if (options.beforeRestore) beforeWorkerRestore = options.beforeRestore
}

export function queueMode(): QueueMode {
  return mode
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
  if (mode === "local") return local.subscribeIngestQueue(listener)
  listeners.add(listener)
  listener(mirror.tasks.map((task) => ({ ...task })))
  return () => listeners.delete(listener)
}

export function getQueue(): readonly IngestTask[] {
  return mode === "local" ? local.getQueue() : mirror.tasks
}

export function getQueueSummary(): QueueSummary {
  return mode === "local" ? local.getQueueSummary() : mirror.summary
}

export function getQueueProjectId(): string {
  return mode === "local" ? local.getQueueProjectId() : mirror.projectId
}

export function hasActiveRun(taskId: string): boolean {
  return mode === "local" ? local.hasActiveRun(taskId) : mirror.activeRunIds.includes(taskId)
}

export function setIngestWorkerLimit(limit: number): void {
  if (mode === "local") local.setIngestWorkerLimit(limit)
  else inBackground("setIngestWorkerLimit", [limit])
}

export function pauseProcessing(): void {
  if (mode === "local") local.pauseProcessing()
  else inBackground("pauseProcessing")
}

export function resumeProcessing(): void {
  if (mode === "local") local.resumeProcessing()
  else inBackground("resumeProcessing")
}

export function clearQueueState(): void {
  if (mode === "local") local.clearQueueState()
  else inBackground("clearQueueState")
}

export async function restoreQueue(projectId: string, projectPath: string): Promise<void> {
  if (mode === "local") return local.restoreQueue(projectId, projectPath)
  // The worker needs the open project's settings before it starts processing.
  await beforeWorkerRestore()
  await call<void>("restoreQueue", [projectId, projectPath], SLOW_CALL_MS)
  await refreshQueueMirror()
}

export async function pauseQueue(): Promise<void> {
  if (mode === "local") return local.pauseQueue()
  await call<void>("pauseQueue", [], SLOW_CALL_MS)
}

export async function enqueueIngest(projectId: string, sourcePath: string, folderContext = ""): Promise<string> {
  if (mode === "local") return local.enqueueIngest(projectId, sourcePath, folderContext)
  return call<string>("enqueueIngest", [projectId, sourcePath, folderContext])
}

export async function enqueueBatch(
  projectId: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  if (mode === "local") return local.enqueueBatch(projectId, files)
  return call<string[]>("enqueueBatch", [projectId, files], SLOW_CALL_MS)
}

export async function enqueueInactiveProjectBatch(
  projectId: string,
  projectPath: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  if (mode === "local") return local.enqueueInactiveProjectBatch(projectId, projectPath, files)
  return call<string[]>("enqueueInactiveProjectBatch", [projectId, projectPath, files], SLOW_CALL_MS)
}

export async function discardTasksForSources(sourcePaths: readonly string[]): Promise<number> {
  if (mode === "local") return local.discardTasksForSources(sourcePaths)
  return call<number>("discardTasksForSources", [sourcePaths])
}

export async function discardInactiveProjectTasksForSources(
  ...args: Parameters<typeof local.discardInactiveProjectTasksForSources>
): ReturnType<typeof local.discardInactiveProjectTasksForSources> {
  if (mode === "local") return local.discardInactiveProjectTasksForSources(...args)
  return call<Awaited<ReturnType<typeof local.discardInactiveProjectTasksForSources>>>(
    "discardInactiveProjectTasksForSources",
    args,
    SLOW_CALL_MS,
  )
}

export async function retryTask(taskId: string): Promise<void> {
  if (mode === "local") return local.retryTask(taskId)
  await call<void>("retryTask", [taskId])
}

export async function retryTasks(taskIds: readonly string[]): Promise<number> {
  if (mode === "local") return local.retryTasks(taskIds)
  return call<number>("retryTasks", [taskIds])
}

export async function retryAllFailedTasks(): Promise<number> {
  if (mode === "local") return local.retryAllFailedTasks()
  return call<number>("retryAllFailedTasks")
}

export async function retryAllStoppedTasks(): Promise<number> {
  if (mode === "local") return local.retryAllStoppedTasks()
  return call<number>("retryAllStoppedTasks")
}

export async function movePendingTask(
  ...args: Parameters<typeof local.movePendingTask>
): ReturnType<typeof local.movePendingTask> {
  if (mode === "local") return local.movePendingTask(...args)
  return call<Awaited<ReturnType<typeof local.movePendingTask>>>("movePendingTask", args)
}

export async function cancelTask(taskId: string): Promise<void> {
  if (mode === "local") return local.cancelTask(taskId)
  await call<void>("cancelTask", [taskId])
}

export async function cancelTasks(taskIds: readonly string[]): Promise<number> {
  if (mode === "local") return local.cancelTasks(taskIds)
  return call<number>("cancelTasks", [taskIds])
}

export async function cancelAllTasks(): Promise<number> {
  if (mode === "local") return local.cancelAllTasks()
  return call<number>("cancelAllTasks")
}

export async function clearAllTasks(): Promise<number> {
  if (mode === "local") return local.clearAllTasks()
  return call<number>("clearAllTasks")
}

export async function removeTask(taskId: string): Promise<boolean> {
  if (mode === "local") return local.removeTask(taskId)
  return call<boolean>("removeTask", [taskId])
}

export async function removeTasks(taskIds: readonly string[]): Promise<number> {
  if (mode === "local") return local.removeTasks(taskIds)
  return call<number>("removeTasks", [taskIds])
}

export async function clearCompletedTasks(): Promise<void> {
  if (mode === "local") return local.clearCompletedTasks()
  await call<void>("clearCompletedTasks")
}

export async function retryQueuePersistence(): Promise<void> {
  if (mode === "local") return local.retryQueuePersistence()
  await call<void>("retryQueuePersistence")
}
