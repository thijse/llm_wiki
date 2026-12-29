/** Keeps the rows the user selected in the ingest queue list in step with the tasks that are still in the queue. */
import type { IngestTask } from "@/lib/ingest-queue"

/**
 * Narrow a selection to the tasks the queue still holds, preserving the
 * original Set when nothing was dropped so React state keeps its identity.
 * Used after a removal rather than clearing the selection outright, because
 * `removeTasks` skips tasks with a live run and those rows must stay
 * selected instead of appearing to have been removed.
 */
export function retainQueuedSelection(
  selected: Set<string>,
  tasks: readonly IngestTask[],
): Set<string> {
  const live = new Set(tasks.map((task) => task.id))
  const next = new Set([...selected].filter((id) => live.has(id)))
  return next.size === selected.size ? selected : next
}
