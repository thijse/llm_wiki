/**
 * The app window's side of the background worker: keeps the worker's settings in step, forwards the
 * window's run and review changes to it, and applies the worker's events to the screen's stores.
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
  setBeforeRestore,
  setIngestWorkerLimit,
  type QueueSnapshot,
} from "@/lib/ingest-queue-client"
import { pushSettingsToWorker, startSettingsSync } from "@/lib/worker-settings"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"
import { workspace, type FileSyncState } from "@/ports"
import type { ReviewItem, ReviewOp } from "@/lib/review-items"
import { useActivityStore, type ActivityItem } from "@/stores/activity-store"
import { setReviewForwarder, useReviewStore } from "@/stores/review-store"
import { useRunStore } from "@/stores/run-store"
import { parseRuns, type RunOp, type RunRecord } from "@/lib/runs"
import { setRunOwner } from "@/lib/window-runs"
import { useWikiStore } from "@/stores/wiki-store"
import { createOutbox } from "@/lib/worker-outbox"
import { useWorkerStatusStore } from "@/stores/worker-status-store"
import { useDedupScanStore } from "@/stores/dedup-scan-store"
import type { DuplicateDetectionProgress } from "@/lib/dedup-runner"
import { applyDedupQueueSnapshot, type DedupQueueSnapshot } from "@/lib/dedup-queue-client"
import { useResearchStore, type ResearchTask } from "@/stores/research-store"
import { applyReindexState } from "@/lib/embedding-reindex-client"
import type { EmbeddingReindexState } from "@/lib/embedding"

const LAST_EVENT_KEY = "llm-wiki.worker.lastEventId"

/** Tells whether an event's project path is the project open in the window. */
function isCurrentProject(projectPath: unknown): projectPath is string {
  const project = useWikiStore.getState().project
  return typeof projectPath === "string" && !!project && normalizePath(project.path) === normalizePath(projectPath)
}

const DEDUP_STAGES = ["loading", "embedding", "scanning"] as const

/** Reads duplicate scan progress from an event, or returns null if the data does not have the expected shape. */
function dedupProgress(value: unknown): DuplicateDetectionProgress | null {
  if (!isRecord(value) || typeof value.completed !== "number" || typeof value.total !== "number") return null
  const stage = DEDUP_STAGES.find((s) => s === value.stage)
  return stage ? { stage, completed: value.completed, total: value.total } : null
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
        const paths = Array.isArray(payload.paths)
          ? payload.paths.filter((path): path is string => typeof path === "string")
          : undefined
        workspace()
          .filesChanged(payload.projectPath, { bumpDataVersion: payload.bumpDataVersion === true, paths })
          .catch((err: unknown) => console.warn("[Worker] File tree refresh failed:", err))
      }
      break
    case "dedupQueue.changed":
      if (Array.isArray(payload.tasks) && isRecord(payload.summary)) {
        // Trusted: the snapshot comes from the worker's own merge queue.
        applyDedupQueueSnapshot(payload as unknown as DedupQueueSnapshot)
      }
      break
    case "research.task":
      if (isRecord(payload.task) && typeof payload.task.id === "string") {
        // Trusted: the task comes from the worker's copy of the window's own research task.
        const { id, ...patch } = payload.task as unknown as ResearchTask
        useResearchStore.getState().updateTask(id, patch)
      }
      break
    case "fileSync.state":
      workspace().fileSyncState(payload as FileSyncState)
      break
    case "dedup.progress": {
      const scan = useDedupScanStore.getState()
      const progress = dedupProgress(payload.progress)
      if (scan.scanning && progress && typeof payload.projectPath === "string" && scan.projectPath === payload.projectPath) {
        useDedupScanStore.setState({ progress })
      }
      break
    }
    case "scheduledImport.scanned":
      if (typeof payload.projectPath === "string" && typeof payload.lastScan === "number") {
        workspace()
          .scheduledImportScanned(payload.projectPath, payload.lastScan)
          .catch((err: unknown) => console.warn("[Worker] Saving the watched folder's scan time failed:", err))
      }
      break
    case "ingest.drained":
      // The worker cleans up the review list itself; nothing to do here.
      break
    case "embedding.reindex":
      if (typeof payload.kind === "string") {
        // Trusted: the state comes from the worker's own embedding module.
        applyReindexState(payload as unknown as EmbeddingReindexState)
      }
      break
    default:
      console.warn(`[Worker] Unknown event topic: ${event.topic}`)
  }
}

/** Fetches the import queue and the activity list from the worker again, to catch up on events the window missed. */
async function resync(): Promise<void> {
  await refreshQueueMirror()
  const items = await workerCall<ActivityItem[]>("activity.list")
  for (const item of items) useActivityStore.getState().upsertItem(item)
}

/** After the worker (re)started, give it the open project again. */
async function reopenProjectInWorker(): Promise<void> {
  await workerCall("clips.start")
  const { project, sourceWatchConfig, sourceWatchAllProjects, scheduledImportConfig } = useWikiStore.getState()
  if (!project) return
  setIngestWorkerLimit(sourceWatchConfig.ingestConcurrency)
  await restoreQueue(project.id, project.path)
  const dedupQueue = await import("@/lib/dedup-queue-client")
  await dedupQueue.restoreQueue(project.id, project.path)
  const { startScheduledImport } = await import("@/lib/scheduled-import-client")
  await startScheduledImport(project, scheduledImportConfig)
  const fileSync = await import("@/lib/project-file-sync-client")
  if (sourceWatchConfig.enabled) await fileSync.startProjectFileSync(project)
  if (sourceWatchAllProjects) await fileSync.startAllProjectFileSync(project)
}

/** Called once before the app renders. All background work runs in the worker. */
export async function initBackgroundWorker(): Promise<void> {
  setBeforeRestore(pushSettingsToWorker)
  const status: WorkerStatus = await workerStatus()
  useWorkerStatusStore.getState().setStatus(status)
  // The worker is the only writer of runs and reviews; while it is down their changes wait here.
  const runOutbox = createOutbox(async (ops: RunOp[]) => {
    await workerCall("runs.apply", { ops })
  })
  const reviewOutbox = createOutbox(async ({ projectPath, ops }: { projectPath: string; ops: ReviewOp[] }) => {
    await workerCall("reviews.apply", { projectPath, ops })
  })
  setRunOwner({
    apply: (ops) => runOutbox.push(ops),
    list: (projectPath) => workerCall<RunRecord[]>("runs.list", { projectPath }),
    stop: (runId) => workerCall<boolean>("runs.stop", { id: runId }),
  })
  setReviewForwarder((projectPath, ops) => reviewOutbox.push({ projectPath, ops }))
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
    useWorkerStatusStore.getState().setStatus(next)
    if (next.state === "ready") {
      const flushed = Promise.all([runOutbox.flush(), reviewOutbox.flush()])
      flushed.catch((err: unknown) => console.warn("[Worker] Sending waiting changes failed:", err))
    }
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
