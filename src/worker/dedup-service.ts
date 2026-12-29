/**
 * The worker's call that scans a project for duplicate pages. Only one scan runs at a time, the
 * user can stop it from the runs list, and its progress is sent to the window as events.
 */
import { runDuplicateDetection } from "@/lib/dedup-runner"
import type { DuplicateGroup } from "@/lib/dedup"
import { runs, settings } from "@/ports"
import type { RpcPeer } from "@/rpc/peer"
import { stringParam } from "@/rpc/params"
import type { Publish } from "./ports"

export interface DedupScanResult {
  groups: DuplicateGroup[]
  /** True when the user stopped the scan. */
  cancelled: boolean
}

/** The duplicate scan runs in the worker while it is on; its progress goes to the window as events. */
export function registerDedupService(peer: RpcPeer, publish: Publish): void {
  let scanning = false
  peer.handle("dedup.scan", async (params): Promise<DedupScanResult> => {
    const projectPath = stringParam(params, "projectPath")
    if (scanning) throw new Error("A duplicate scan is already running")
    scanning = true
    const controller = new AbortController()
    try {
      const groups = await runDuplicateDetection(projectPath, settings().llmConfig, {
        signal: controller.signal,
        onRun: (runId) => runs().onStop(runId, () => controller.abort()),
        onProgress: (progress) => publish("dedup.progress", { projectPath, progress }),
      })
      return { groups, cancelled: false }
    } catch (err) {
      if (controller.signal.aborted) return { groups: [], cancelled: true }
      throw err
    } finally {
      scanning = false
    }
  })
}
