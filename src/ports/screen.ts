import { installWorkflowPorts } from "@/ports"
import { useActivityStore } from "@/stores/activity-store"
import { useChatStore } from "@/stores/chat-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"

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
      addItems: (items) => useReviewStore.getState().addItems(items),
      replaced: (projectPath, items) => {
        const active = useWikiStore.getState().project
        if (active && pathKey(active.path) === pathKey(projectPath)) {
          useReviewStore.getState().setItems(items)
        }
      },
    },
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
    },
    chat: () => useChatStore.getState(),
  })
}
