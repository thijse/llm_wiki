/** Answers the local API's and the MCP server's ingest control requests, in the background worker. */
import {
  getQueue,
  getQueueProjectId,
  getQueueSummary,
  isQueuePaused,
  pauseProcessing,
  resumeProcessing,
  retryAllFailedTasks,
} from "@/lib/ingest-queue"

/** Status lists at most this many unfinished tasks; the rest are only counted. */
export const MAX_STATUS_TASKS = 100

/** One ingest control request. `{ error, status }` is turned into an HTTP error by the Rust side. */
export async function handleIngestApiRequest(
  action: string,
  projectId: string,
): Promise<Record<string, unknown>> {
  if (projectId !== getQueueProjectId()) {
    return {
      error: "Ingest only runs for the project open in the desktop app; open this project first.",
      status: 409,
    }
  }
  switch (action) {
    case "status": {
      const unfinished = getQueue().filter((task) => task.status !== "done")
      return {
        summary: getQueueSummary(),
        tasks: unfinished.slice(0, MAX_STATUS_TASKS).map((task) => ({
          id: task.id,
          sourcePath: task.sourcePath,
          folderContext: task.folderContext,
          status: task.status,
          error: task.error,
          retryCount: task.retryCount,
          addedAt: task.addedAt,
        })),
        omittedTasks: Math.max(0, unfinished.length - MAX_STATUS_TASKS),
      }
    }
    case "pause":
      pauseProcessing()
      return { paused: true, summary: getQueueSummary() }
    case "resume":
      resumeProcessing()
      // A queue that failed to load or save stays paused until that is fixed.
      return { resumed: !isQueuePaused(), summary: getQueueSummary() }
    case "retry-failed":
      return { requeued: await retryAllFailedTasks(), summary: getQueueSummary() }
    default:
      return { error: `Unknown ingest action: ${action}`, status: 400 }
  }
}
