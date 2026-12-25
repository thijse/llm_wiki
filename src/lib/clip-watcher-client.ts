/** The app window's way to clip pickup: in the background worker when it is on, otherwise here. */
import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"

export async function startClipWatcher(): Promise<void> {
  if (queueMode() === "worker") {
    await workerCall("clips.start")
    return
  }
  ;(await import("@/lib/clip-watcher")).startClipWatcher()
}
