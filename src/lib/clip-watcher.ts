/**
 * Picks up web clips the browser extension saved, and queues the open project's clips for import.
 * Runs in the background worker when it is on, otherwise in the app window (see clip-watcher-client.ts).
 */
import { takePendingClips } from "@/commands/clips"
import { enqueueIngest } from "@/lib/ingest-queue"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { normalizePath } from "@/lib/path-utils"
import { settings, workspace } from "@/ports"

const POLL_INTERVAL = 3000
let intervalId: ReturnType<typeof setInterval> | null = null
let checking = false

/** One check; exported for tests. */
export async function pickUpClips(): Promise<void> {
  if (checking) return
  checking = true
  try {
    const clips = await takePendingClips()
    if (clips.length === 0) return
    const { project, llmConfig } = settings()
    if (!project) return
    for (const clip of clips) {
      if (normalizePath(clip.projectPath) !== normalizePath(project.path)) continue
      await workspace().filesChanged(project.path)
      // The queue keeps the task across restarts and shows it on the Activity page.
      if (hasUsableLlm(llmConfig)) {
        await enqueueIngest(project.id, clip.filePath).catch((err: unknown) => {
          console.error("Failed to enqueue web clip:", err)
        })
      }
    }
  } catch {
    // The settings or the Rust core are not ready yet; the next check tries again.
  } finally {
    checking = false
  }
}

/** Starts checking for new web clips every few seconds. Calling it again while it runs does nothing. */
export function startClipWatcher(): void {
  if (intervalId) return
  intervalId = setInterval(() => {
    pickUpClips().catch((err: unknown) => console.error("Clip pickup failed:", err))
  }, POLL_INTERVAL)
}

/** Stops the regular check for web clips. */
export function stopClipWatcher(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
  }
}
