/**
 * The app window's way to start a duplicate page scan. The scan runs in the
 * background worker, and this file puts its state and result in the dedup scan store.
 */
import { workerCall } from "@/commands/worker"
import type { DuplicateGroup } from "@/lib/dedup"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useDedupScanStore } from "@/stores/dedup-scan-store"

/** A scan asks the model about many pages; on a large wiki that takes a while. */
const SCAN_TIMEOUT_MS = 2 * 60 * 60_000

/** The groups found, or null when the scan was stopped. */
async function detect(projectPath: string): Promise<DuplicateGroup[] | null> {
  // The worker sends its progress as events (see worker-events.ts) and uses its copy of the settings.
  await pushSettingsToWorker()
  const result = await workerCall<{ groups: DuplicateGroup[]; cancelled: boolean }>("dedup.scan", { projectPath }, SCAN_TIMEOUT_MS)
  return result.cancelled ? null : result.groups
}

/** Starts a duplicate scan unless one is running; the result goes to the dedup scan store. */
export async function startDuplicateScan(projectPath: string): Promise<void> {
  if (useDedupScanStore.getState().scanning) return
  useDedupScanStore.setState({
    projectPath,
    scanning: true,
    error: null,
    groups: [],
    completed: false,
    progress: { stage: "loading", completed: 0, total: 1 },
  })
  try {
    const detected = await detect(projectPath)
    if (detected) {
      useDedupScanStore.setState({
        groups: detected.map((group) => ({ group, canonicalSlug: group.slugs[0], skipped: false })),
        completed: true,
      })
    }
  } catch (err) {
    useDedupScanStore.setState({ error: err instanceof Error ? err.message : String(err) })
  } finally {
    useDedupScanStore.setState({ scanning: false, progress: null })
  }
}
