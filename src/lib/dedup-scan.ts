import { runDuplicateDetection } from "@/lib/dedup-runner"
import { registerRunAbort } from "@/lib/window-runs"
import { useDedupScanStore } from "@/stores/dedup-scan-store"
import type { LlmConfig } from "@/stores/wiki-store"

/** Starts a duplicate scan unless one is running; the result goes to the dedup scan store. */
export async function startDuplicateScan(projectPath: string, llmConfig: LlmConfig): Promise<void> {
  if (useDedupScanStore.getState().scanning) return
  useDedupScanStore.setState({
    projectPath,
    scanning: true,
    error: null,
    groups: [],
    completed: false,
    progress: { stage: "loading", completed: 0, total: 1 },
  })
  const controller = new AbortController()
  let unregister = () => {}
  try {
    const detected = await runDuplicateDetection(projectPath, llmConfig, {
      signal: controller.signal,
      onRun: (runId) => {
        unregister = registerRunAbort(runId, controller)
      },
      onProgress: (progress) => useDedupScanStore.setState({ progress }),
    })
    useDedupScanStore.setState({
      groups: detected.map((group) => ({ group, canonicalSlug: group.slugs[0], skipped: false })),
      completed: true,
    })
  } catch (err) {
    if (!controller.signal.aborted) useDedupScanStore.setState({ error: err instanceof Error ? err.message : String(err) })
  } finally {
    unregister()
    useDedupScanStore.setState({ scanning: false, progress: null })
  }
}
