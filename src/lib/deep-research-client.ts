/**
 * The app window's way to deep research. The window keeps the task list the research panel shows;
 * the research itself runs in the background worker.
 */
import { workerCall } from "@/commands/worker"
import type { ResearchBatchInput } from "@/lib/deep-research"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useResearchStore } from "@/stores/research-store"

export type { ResearchBatchInput } from "@/lib/deep-research"

/** Sends the given research tasks to the background worker. If that fails, the tasks are marked as failed with the error. */
function start(projectPath: string, taskIds: string[]): void {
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
  searchQueries?: string[],
  sourceReviewId?: string,
): string {
  const store = useResearchStore.getState()
  const taskId = store.addTask(topic)
  if (searchQueries && searchQueries.length > 0) store.updateTask(taskId, { searchQueries })
  if (sourceReviewId) store.updateTask(taskId, { sourceReviewId })
  store.setPanelOpen(true)
  start(projectPath, [taskId])
  return taskId
}

/** Queues several research tasks at once, skipping empty topics, and returns the new task ids. */
export function queueResearchBatch(projectPath: string, inputs: ResearchBatchInput[]): string[] {
  const normalized = inputs
    .map((input) => ({ ...input, topic: input.topic.trim() }))
    .filter((input) => input.topic.length > 0)
  if (normalized.length === 0) return []
  const ids = useResearchStore.getState().addTasks(normalized)
  start(projectPath, ids)
  return ids
}

/** On a project switch: the worker forgets its research tasks too. */
export async function clearResearch(): Promise<void> {
  await workerCall("research.clear")
}
