import { installWorkflowPorts } from "@/ports"
import { useActivityStore } from "@/stores/activity-store"
import { useChatStore } from "@/stores/chat-store"
import { reviewForwarder, useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { applyReviewOps } from "@/lib/review-items"
import { runsPortFrom } from "@/lib/runs"
import { applyRunOpInWindow, windowRunStops } from "@/lib/window-runs"

function pathKey(path: string): string {
  const normalized = normalizePath(path)
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized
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
    },
    runs: runsPortFrom(applyRunOpInWindow, windowRunStops),
    workspace: {
      // Imported at call time so these screen modules stay out of the workflow code's imports.
      async filesChanged(projectPath, options) {
        const { refreshProjectFileTree } = await import("@/lib/project-file-tree-refresh")
        await refreshProjectFileTree(projectPath, options)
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
  })
}
