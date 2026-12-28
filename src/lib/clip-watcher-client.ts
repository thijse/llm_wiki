/** The app window's way to clip pickup, which runs in the background worker. */
import { workerCall } from "@/commands/worker"

export async function startClipWatcher(): Promise<void> {
  await workerCall("clips.start")
}
