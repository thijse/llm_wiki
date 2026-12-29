/**
 * The workflow ports for the app window. They connect the shared workflow code to the window's
 * stores (activity, reviews, research, chat and the wiki itself).
 *
 * The ingest queue is the exception: the background worker owns it, so the window's port only
 * forwards calls to the worker.
 */
import { installWorkflowPorts } from "@/ports"
import { useActivityStore } from "@/stores/activity-store"
import { useChatStore } from "@/stores/chat-store"
import { useFileSyncStore } from "@/stores/file-sync-store"
import { useResearchStore } from "@/stores/research-store"
import { reviewForwarder, useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { applyReviewOps } from "@/lib/review-items"
import { runsPortFrom } from "@/lib/runs"
import { applyRunOpInWindow, windowRunStops } from "@/lib/window-runs"
import type { IngestQueuePort } from "@/ports"

// Imported at call time: tests mock the worker commands that the client uses.
const queueClient = () => import("@/lib/ingest-queue-client")

/** The background worker owns the queue; the window asks it. */
const workerQueue: IngestQueuePort = {
  enqueueBatch: async (...args) => (await queueClient()).enqueueBatch(...args),
  enqueueInactiveProjectBatch: async (...args) => (await queueClient()).enqueueInactiveProjectBatch(...args),
  discardTasksForSources: async (...args) => (await queueClient()).discardTasksForSources(...args),
  discardInactiveProjectTasksForSources: async (...args) =>
    (await queueClient()).discardInactiveProjectTasksForSources(...args),
}

/** Makes a path comparable: normalizes slashes, and lowercases Windows drive and network paths, which ignore case. */
function pathKey(path: string): string {
  const normalized = normalizePath(path)
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized
}

/** Reads the open file again when it is among the changed files, or closes it when it is gone. */
async function reloadOpenFile(projectPath: string, relativePaths: string[]): Promise<void> {
  const selectedFile = useWikiStore.getState().selectedFile
  if (!selectedFile) return
  const pp = normalizePath(projectPath)
  const selected = normalizePath(selectedFile)
  const selectedRel = selected.startsWith(`${pp}/`) ? selected.slice(pp.length + 1) : selected
  if (!relativePaths.includes(selectedRel)) return
  // Imported at call time: tests mock the file commands.
  const { readFile } = await import("@/commands/fs")
  try {
    const content = await readFile(selected)
    useWikiStore.getState().setFileContent(content)
  } catch {
    useWikiStore.getState().setSelectedFile(null)
    useWikiStore.getState().setFileContent("")
  }
}

/** Workflow ports backed by the screen's stores: the workflows run in the app window. */
export function installScreenPorts(): void {
  installWorkflowPorts({
    settings: () => useWikiStore.getState(),
    activity: {
      addItem: (item) => useActivityStore.getState().addItem(item),
      updateItem: (id, updates) => useActivityStore.getState().updateItem(id, updates),
      appendDetail: (id, text) => useActivityStore.getState().appendDetail(id, text),
      getItem: (id) => useActivityStore.getState().items.find((item) => item.id === id),
    },
    reviews: {
      async apply(projectPath, ops) {
        const active = useWikiStore.getState().project
        if (active && pathKey(active.path) === pathKey(projectPath)) {
          // Auto-save writes the file, or the forwarder hands the change to the worker.
          useReviewStore.getState().applyOps(ops)
          return
        }
        const forward = reviewForwarder()
        if (forward) {
          await forward(projectPath, ops)
          return
        }
        // Imported at call time: tests mock the file commands that persist.ts uses.
        const { loadReviewItems, saveReviewItems } = await import("@/lib/persist")
        const result = applyReviewOps(await loadReviewItems(projectPath), ops)
        if (result.changed) await saveReviewItems(projectPath, result.items)
      },
      async list(projectPath) {
        const active = useWikiStore.getState().project
        if (active && pathKey(active.path) === pathKey(projectPath)) return useReviewStore.getState().items
        const { loadReviewItems } = await import("@/lib/persist")
        return loadReviewItems(projectPath)
      },
    },
    runs: runsPortFrom(applyRunOpInWindow, windowRunStops),
    workspace: {
      // Imported at call time so these screen modules stay out of the workflow code's imports.
      async filesChanged(projectPath, options) {
        const { refreshProjectFileTree } = await import("@/lib/project-file-tree-refresh")
        await refreshProjectFileTree(projectPath, { bumpDataVersion: options?.bumpDataVersion })
        if (options?.paths) await reloadOpenFile(projectPath, options.paths)
      },
      fileSyncState(state) {
        const store = useFileSyncStore.getState()
        if (state.clear) store.clear()
        if (state.running !== undefined) store.setRunning(state.running)
        if (state.lastError !== undefined) store.setLastError(state.lastError)
        if (state.tasks) store.setTasks(state.tasks)
      },
      async queueDrained(projectPath, signal) {
        const { sweepResolvedReviews } = await import("@/lib/sweep-reviews")
        // The queue aborts the signal when it is cleared (project switch) during the import.
        if (signal.aborted) return
        await sweepResolvedReviews(projectPath, signal)
      },
      async scheduledImportScanned(projectPath, lastScan) {
        const { loadScheduledImportConfig, saveScheduledImportConfig } = await import("@/lib/project-store")
        const config = await loadScheduledImportConfig(projectPath)
        if (!config) return
        await saveScheduledImportConfig(projectPath, { ...config, lastScan })
        const active = useWikiStore.getState().project
        if (active && pathKey(active.path) === pathKey(projectPath)) {
          useWikiStore.getState().setScheduledImportConfig({ ...config, lastScan })
        }
      },
    },
    chat: () => useChatStore.getState(),
    ingestQueue: workerQueue,
    research: {
      tasks: () => useResearchStore.getState().tasks,
      update: (taskId, patch) => useResearchStore.getState().updateTask(taskId, patch),
    },
  })
}
