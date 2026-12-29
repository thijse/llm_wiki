/** The app window's way to rebuild the embedding index, which runs in the background worker. */
import { workerCall } from "@/commands/worker"
import type { EmbeddingReindexState } from "@/lib/embedding"
import { pushSettingsToWorker } from "@/lib/worker-settings"

const REINDEX_TIMEOUT_MS = 2 * 60 * 60_000

let state: EmbeddingReindexState = { kind: "idle" }
const listeners = new Set<() => void>()

/** Returns the last reindex state the worker reported; it is "idle" until the first event arrives. */
export function getReindexState(): EmbeddingReindexState {
  return state
}

/** Calls the listener on every new reindex state and returns a function that removes it again. */
export function subscribeReindexState(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** A state from the worker (event embedding.reindex). */
export function applyReindexState(next: EmbeddingReindexState): void {
  state = next
  for (const listener of listeners) listener()
}

/** Returns the number of pages written; progress arrives as events. */
export async function reindexAllPages(projectPath: string): Promise<number> {
  await pushSettingsToWorker()
  return workerCall<number>("embedding.reindex", { projectPath }, REINDEX_TIMEOUT_MS)
}
