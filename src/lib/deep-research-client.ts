/**
 * The app window's way to deep research. The window keeps the task list the research panel shows;
 * the research itself runs in the background worker when that is on, otherwise here.
 */
import { workerCall } from "@/commands/worker"
import { startResearchQueue, type ResearchBatchInput } from "@/lib/deep-research"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useResearchStore } from "@/stores/research-store"
import type { LlmConfig, SearchApiConfig } from "@/stores/wiki-store"

export type { ResearchBatchInput } from "@/lib/deep-research"

function start(projectPath: string, taskIds: string[], llmConfig: LlmConfig, searchConfig: SearchApiConfig): void {
  if (queueMode() !== "worker") {
    // On the next tick, so React has rendered the panel.
    setTimeout(() => startResearchQueue(projectPath, llmConfig, searchConfig), 50)
    return
  }
  const ids = new Set(taskIds)
  const tasks = useResearchStore.getState().tasks.filter((task) => ids.has(task.id))
  pushSettingsToWorker()
    .then(() => workerCall("research.queue", { projectPath, tasks }))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      for (const id of ids) useResearchStore.getState().updateTask(id, { status: "error", error: message })
    })
}

/** Queues one research task and opens the research panel. */
export function queueResearch(
  projectPath: string,
  topic: string,
  llmConfig: LlmConfig,
  searchConfig: SearchApiConfig,
  searchQueries?: string[],
  sourceReviewId?: string,
): string {
  const store = useResearchStore.getState()
  const taskId = store.addTask(topic)
  if (searchQueries && searchQueries.length > 0) store.updateTask(taskId, { searchQueries })
  if (sourceReviewId) store.updateTask(taskId, { sourceReviewId })
  store.setPanelOpen(true)
  start(projectPath, [taskId], llmConfig, searchConfig)
  return taskId
}

export function queueResearchBatch(
  projectPath: string,
  inputs: ResearchBatchInput[],
  llmConfig: LlmConfig,
  searchConfig: SearchApiConfig,
): string[] {
  const normalized = inputs
    .map((input) => ({ ...input, topic: input.topic.trim() }))
    .filter((input) => input.topic.length > 0)
  if (normalized.length === 0) return []
  const ids = useResearchStore.getState().addTasks(normalized)
  start(projectPath, ids, llmConfig, searchConfig)
  return ids
}

/** On a project switch: the worker forgets its research tasks too. */
export async function clearResearch(): Promise<void> {
  if (queueMode() === "worker") await workerCall("research.clear")
}
