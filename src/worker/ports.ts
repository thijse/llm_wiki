import type { ActivityItem } from "@/stores/activity-store"
import type { WorkflowPorts, WorkflowSettings } from "@/ports"
import type { ReviewOp } from "@/lib/review-items"
import { runsPortFrom, type RunOp, type RunStops } from "@/lib/runs"
import type { ReviewItem } from "@/lib/review-items"
import { sweepResolvedReviews } from "@/lib/sweep-reviews"

export type Publish = (topic: string, payload: unknown) => void
export interface WorkerReviews {
  apply(projectPath: string, ops: ReviewOp[]): Promise<unknown>
  list(projectPath: string): Promise<ReviewItem[]>
}
export type ApplyRun = (op: RunOp) => unknown

/** Finished activity items kept for a window that reloads and asks for the list. */
const MAX_FINISHED_ITEMS = 100

/**
 * Workflow ports for the worker. Settings are a snapshot the app window pushes (`settings.update`);
 * everything the screen shows is published as an event that the Rust core relays to the window.
 */
export function createWorkerPorts(publish: Publish, reviews: WorkerReviews, applyRun: ApplyRun, runStops?: RunStops) {
  let snapshot: WorkflowSettings | null = null
  const items = new Map<string, ActivityItem>()
  let counter = 0

  const upsert = (item: ActivityItem) => {
    items.set(item.id, item)
    publish("activity.upsert", { item })
    const finished = [...items.values()].filter((i) => i.status !== "running")
    for (const old of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_ITEMS))) items.delete(old.id)
  }

  const ports: WorkflowPorts = {
    settings() {
      if (!snapshot) throw new Error("The background worker has not received the settings from the app yet")
      return snapshot
    },
    activity: {
      addItem(item) {
        const id = `w-activity-${++counter}`
        upsert({ ...item, id, createdAt: Date.now() })
        return id
      },
      updateItem(id, updates) {
        const item = items.get(id)
        if (item) upsert({ ...item, ...updates })
      },
      appendDetail(id, text) {
        const item = items.get(id)
        if (item) upsert({ ...item, detail: item.detail + text })
      },
      getItem: (id) => items.get(id),
    },
    reviews: {
      async apply(projectPath, ops) {
        await reviews.apply(projectPath, ops)
      },
      list: (projectPath) => reviews.list(projectPath),
    },
    runs: runsPortFrom(applyRun, runStops),
    workspace: {
      async filesChanged(projectPath, options) {
        publish("files.changed", {
          projectPath,
          bumpDataVersion: options?.bumpDataVersion ?? false,
          ...(options?.paths ? { paths: options.paths } : {}),
        })
      },
      fileSyncState(state) {
        publish("fileSync.state", state)
      },
      async queueDrained(projectPath, signal) {
        if (signal.aborted) return
        publish("ingest.drained", { projectPath })
        await sweepResolvedReviews(projectPath, signal)
      },
      async scheduledImportScanned(projectPath, lastScan) {
        publish("scheduledImport.scanned", { projectPath, lastScan })
      },
    },
  }

  return {
    ports,
    setSettings(next: WorkflowSettings) {
      snapshot = next
    },
    hasSettings: () => snapshot !== null,
    activityItems: () => [...items.values()],
  }
}
