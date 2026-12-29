/** The app window's way to clip pickup, which runs in the background worker. */
import { workerCall } from "@/commands/worker"

/** Asks the background worker to start picking up clips saved by the browser extension. */
export async function startClipWatcher(): Promise<void> {
  await workerCall("clips.start")
}
