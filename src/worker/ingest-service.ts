/**
 * The worker's calls for the ingest queue, the list of source files waiting to be turned into wiki
 * pages. The window and the local API add, stop, retry and remove tasks through these calls.
 *
 * After each change the worker sends the window a fresh snapshot of the queue, at most every 200
 * milliseconds, so the window can show the queue without asking for it.
 */
import {
  cancelAllTasks,
  clearAllTasks,
  cancelTask,
  cancelTasks,
  clearCompletedTasks,
  clearQueueState,
  discardInactiveProjectTasksForSources,
  discardTasksForSources,
  enqueueBatch,
  enqueueInactiveProjectBatch,
  enqueueIngest,
  getIngestWorkerLimit,
  getQueue,
  getQueueProjectId,
  getQueueSummary,
  hasActiveRun,
  movePendingTask,
  pauseProcessing,
  pauseQueue,
  removeTask,
  removeTasks,
  restoreQueue,
  resumeProcessing,
  retryAllFailedTasks,
  retryAllStoppedTasks,
  retryQueuePersistence,
  retryTask,
  retryTasks,
  setIngestWorkerLimit,
  subscribeIngestQueue,
} from "@/lib/ingest-queue"
import { handleIngestApiRequest } from "@/lib/ingest-api-control"
import type { RpcPeer } from "@/rpc/peer"
import { argsParam, stringParam } from "@/rpc/params"
import type { Publish } from "./ports"

/** Queue functions the app window and the API may call, as `ingest.<name>` with `{ args: [...] }`. */
const QUEUE_METHODS = {
  cancelAllTasks,
  clearAllTasks,
  cancelTask,
  cancelTasks,
  clearCompletedTasks,
  clearQueueState,
  discardInactiveProjectTasksForSources,
  discardTasksForSources,
  enqueueBatch,
  enqueueInactiveProjectBatch,
  enqueueIngest,
  getIngestWorkerLimit,
  getQueue,
  getQueueSummary,
  movePendingTask,
  pauseProcessing,
  pauseQueue,
  removeTask,
  removeTasks,
  restoreQueue,
  resumeProcessing,
  retryAllFailedTasks,
  retryAllStoppedTasks,
  retryQueuePersistence,
  retryTask,
  retryTasks,
  setIngestWorkerLimit,
} as const

export const INGEST_QUEUE_METHODS = Object.keys(QUEUE_METHODS)

/** What the app window's mirror needs to answer its synchronous queue questions. */
export function queueSnapshot() {
  const tasks = getQueue()
  return {
    projectId: getQueueProjectId(),
    tasks,
    summary: getQueueSummary(),
    activeRunIds: tasks.filter((task) => hasActiveRun(task.id)).map((task) => task.id),
  }
}

const QUEUE_EVENT_INTERVAL_MS = 200

/** Registers the "ingest.*" calls and sends a queue snapshot to the window after every queue change. */
export function registerIngestService(peer: RpcPeer, publish: Publish): void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const publishQueue = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      publish("ingest.queue", queueSnapshot())
    }, QUEUE_EVENT_INTERVAL_MS)
  }
  subscribeIngestQueue(publishQueue)

  for (const [name, fn] of Object.entries(QUEUE_METHODS)) {
    const call = fn as (...args: unknown[]) => unknown
    peer.handle(`ingest.${name}`, async (params) => {
      const result = await call(...argsParam(params))
      // Pause, resume and worker limits change the summary without changing the task list.
      publishQueue()
      return result
    })
  }
  peer.handle("ingest.snapshot", () => queueSnapshot())
  peer.handle("ingest.control", (params) =>
    handleIngestApiRequest(stringParam(params, "action"), stringParam(params, "projectId")),
  )
}
