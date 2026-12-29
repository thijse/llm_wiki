/**
 * The worker's calls for the queue that merges duplicate pages. The window adds, pauses, retries
 * or cancels merges through these calls, and gets a snapshot of the queue as an event at most
 * every 200 milliseconds while it changes.
 */
import {
  cancelTask,
  enqueueMerge,
  getQueue,
  getQueueSummary,
  pauseQueue,
  restoreQueue,
  resumeProcessing,
  retryTask,
  subscribeDedupQueue,
} from "@/lib/dedup-queue"
import type { RpcPeer } from "@/rpc/peer"
import { argsParam } from "@/rpc/params"
import type { Publish } from "./ports"

/** Merge-queue functions the app window may call, as `dedupQueue.<name>` with `{ args: [...] }`. */
const METHODS = { cancelTask, enqueueMerge, pauseQueue, restoreQueue, resumeProcessing, retryTask } as const

/** Returns the current merge tasks together with their summary counts, as sent to the window. */
export function dedupQueueSnapshot() {
  return { tasks: getQueue(), summary: getQueueSummary() }
}

const EVENT_INTERVAL_MS = 200

/** The duplicate merge queue runs in the worker while it is on; the window shows its snapshots. */
export function registerDedupQueueService(peer: RpcPeer, publish: Publish): void {
  let timer: ReturnType<typeof setTimeout> | null = null
  subscribeDedupQueue(() => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      publish("dedupQueue.changed", dedupQueueSnapshot())
    }, EVENT_INTERVAL_MS)
  })
  for (const [name, fn] of Object.entries(METHODS)) {
    const call = fn as (...args: unknown[]) => unknown
    peer.handle(`dedupQueue.${name}`, async (params) => call(...argsParam(params)))
  }
  peer.handle("dedupQueue.snapshot", () => dedupQueueSnapshot())
}
