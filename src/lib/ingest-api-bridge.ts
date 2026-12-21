import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { invoke } from "@tauri-apps/api/core"
import {
  getQueue,
  getQueueProjectId,
  getQueueSummary,
  isQueuePaused,
  pauseProcessing,
  resumeProcessing,
  retryAllFailedTasks,
} from "@/lib/ingest-queue"

interface IngestApiRequest {
  requestId: string
  action: string
  projectId: string
}

/** Status lists at most this many unfinished tasks; the rest are only counted. */
export const MAX_STATUS_TASKS = 100

let listening: Promise<UnlistenFn> | null = null

/**
 * Answers one ingest control request from the local API / MCP server.
 * `{ error, status }` is turned into an HTTP error by the Rust side.
 */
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

/** Starts answering `ingest-api://request` events. Repeated calls reuse one listener. */
export function startIngestApiBridge(): Promise<UnlistenFn> {
  listening ??= listen<IngestApiRequest>("ingest-api://request", async ({ payload }) => {
    let result: Record<string, unknown>
    try {
      result = await handleIngestApiRequest(payload.action, payload.projectId)
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) }
    }
    await invoke("ingest_api_response", { requestId: payload.requestId, result }).catch((err) =>
      console.error("[Ingest API Bridge] Failed to send response:", err),
    )
  }).catch((err) => {
    listening = null
    throw err
  })
  return listening
}
