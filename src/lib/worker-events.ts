/**
 * The app window's side of the background worker: chooses who drives the ingest queue, keeps the
 * worker's settings in step, and applies the worker's events through the screen's own ports.
 */
import {
  onWorkerEvent,
  onWorkerStatus,
  workerCall,
  workerEventsSince,
  workerStatus,
  type WorkerEvent,
  type WorkerStatus,
} from "@/commands/worker"
import {
  applyQueueSnapshot,
  refreshQueueMirror,
  restoreQueue,
  setIngestWorkerLimit,
  setQueueMode,
  type QueueSnapshot,
} from "@/lib/ingest-queue-client"
import { pushSettingsToWorker, startSettingsSync } from "@/lib/worker-settings"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"
import { workspace } from "@/ports"
import { applyReviewOps, type ReviewItem } from "@/lib/review-items"
import { loadReviewItems, saveReviewItems } from "@/lib/persist"
import { useActivityStore, type ActivityItem } from "@/stores/activity-store"
import { setReviewForwarder, useReviewStore } from "@/stores/review-store"
import { useRunStore } from "@/stores/run-store"
import { parseRuns, type RunRecord } from "@/lib/runs"
import { setRunOwner } from "@/lib/window-runs"
import { useWikiStore } from "@/stores/wiki-store"

const LAST_EVENT_KEY = "llm-wiki.worker.lastEventId"

function isCurrentProject(projectPath: unknown): projectPath is string {
  const project = useWikiStore.getState().project
  return typeof projectPath === "string" && !!project && normalizePath(project.path) === normalizePath(projectPath)
}

/** Apply one worker event to the screen. Every handler tolerates seeing an event twice. */
export function applyWorkerEvent(event: WorkerEvent): void {
  const payload = isRecord(event.payload) ? event.payload : {}
  switch (event.topic) {
    case "ingest.queue":
      applyQueueSnapshot(payload as unknown as QueueSnapshot)
      break
    case "activity.upsert":
      if (isRecord(payload.item)) useActivityStore.getState().upsertItem(payload.item as unknown as ActivityItem)
      break
    case "runs.changed": {
      const [run] = parseRuns([payload.run])
      if (run) useRunStore.getState().upsert(run)
      break
    }
    case "reviews.changed":
      // The worker owns review.json; its list replaces the window's copy.
      if (isCurrentProject(payload.projectPath) && Array.isArray(payload.items)) {
        useReviewStore.getState().setItems(payload.items as ReviewItem[])
      }
      break
    case "files.changed":
      if (isCurrentProject(payload.projectPath)) {
        workspace()
          .filesChanged(payload.projectPath, { bumpDataVersion: payload.bumpDataVersion === true })
          .catch((err: unknown) => console.warn("[Worker] File tree refresh failed:", err))
      }
      break
    case "scheduledImport.scanned":
      if (typeof payload.projectPath === "string" && typeof payload.lastScan === "number") {
        workspace()
          .scheduledImportScanned(payload.projectPath, payload.lastScan)
          .catch((err: unknown) => console.warn("[Worker] Saving the watched folder's scan time failed:", err))
      }
      break
    case "ingest.drained":
      if (isCurrentProject(payload.projectPath)) {
        workspace()
          .queueDrained(payload.projectPath, new AbortController().signal)
          .catch((err: unknown) => console.warn("[Worker] Review sweep failed:", err))
      }
      break
    default:
      console.warn(`[Worker] Unknown event topic: ${event.topic}`)
  }
}

async function resync(): Promise<void> {
  await refreshQueueMirror()
  const items = await workerCall<ActivityItem[]>("activity.list")
  for (const item of items) useActivityStore.getState().upsertItem(item)
}

/** After the worker (re)started, give it the open project again. */
async function reopenProjectInWorker(): Promise<void> {
  const { project, sourceWatchConfig, scheduledImportConfig } = useWikiStore.getState()
  if (!project) return
  setIngestWorkerLimit(sourceWatchConfig.ingestConcurrency)
  await restoreQueue(project.id, project.path)
  const { startScheduledImport } = await import("@/lib/scheduled-import-client")
  await startScheduledImport(project, scheduledImportConfig)
}

/**
 * Called once before the app renders. Without a running Tauri backend (or with the worker turned
 * off) the queue stays in the window, as before.
 */
export async function initBackgroundWorker(): Promise<void> {
  let status: WorkerStatus
  try {
    status = await workerStatus()
  } catch {
    setQueueMode("local")
    return
  }
  if (!status.enabled) {
    setQueueMode("local")
    return
  }
  setQueueMode("worker", { beforeRestore: pushSettingsToWorker })
  setRunOwner({
    apply: async (ops) => {
      await workerCall("runs.apply", { ops })
    },
    list: (projectPath) => workerCall<RunRecord[]>("runs.list", { projectPath }),
    stop: (runId) => workerCall<boolean>("runs.stop", { id: runId }),
  })
  setReviewForwarder(async (projectPath, ops) => {
    try {
      await workerCall("reviews.apply", { projectPath, ops })
    } catch (err) {
      // The worker reads the file before every change, so writing it here loses nothing.
      console.warn("[Worker] The background worker did not take a review change; saving it directly:", err)
      const result = applyReviewOps(await loadReviewItems(projectPath), ops)
      if (result.changed) await saveReviewItems(projectPath, result.items)
    }
  })
  startSettingsSync()

  let lastId = Number(sessionStorage.getItem(LAST_EVENT_KEY) ?? "0") || 0
  const receive = (event: WorkerEvent) => {
    if (event.id <= lastId) return
    lastId = event.id
    sessionStorage.setItem(LAST_EVENT_KEY, String(lastId))
    applyWorkerEvent(event)
  }
  await onWorkerEvent(receive)

  let generation = status.generation
  await onWorkerStatus((next) => {
    if (next.state !== "ready" || next.generation === generation) return
    generation = next.generation
    reopenProjectInWorker().catch((err: unknown) => console.error("[Worker] Failed to reopen the project:", err))
  })

  // Catch up on what happened while the window was reloading.
  const since = await workerEventsSince(lastId)
  for (const event of since.events) receive(event)
  if (since.reset && status.state === "ready") {
    await resync().catch((err: unknown) => console.warn("[Worker] Resync failed:", err))
  }
}
