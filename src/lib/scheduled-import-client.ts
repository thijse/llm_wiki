/**
 * The app window's way to the watched folder. With the background worker on, the worker runs it
 * (its timer and its scans); otherwise it runs here, as before. The mode is chosen at start-up
 * together with the ingest queue's.
 */
import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import { saveScheduledImportConfig } from "@/lib/project-store"
import type { ScanResult } from "@/lib/scheduled-import"
import { useWikiStore, type ScheduledImportConfig, type SourceFileFilters } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"

/** A scan copies files and may remove sources; that can take a while on a large folder. */
const SCAN_TIMEOUT_MS = 30 * 60_000

const inWorker = () => queueMode() === "worker"
const local = () => import("@/lib/scheduled-import")
const projectRef = (project: WikiProject) => ({ id: project.id, name: project.name, path: project.path })

export async function startScheduledImport(project: WikiProject, config: ScheduledImportConfig): Promise<void> {
  if (inWorker()) {
    await workerCall("scheduledImport.start", { project: projectRef(project), config })
    return
  }
  ;(await local()).startScheduledImport(project, config)
}

export async function stopScheduledImport(): Promise<void> {
  if (inWorker()) {
    await workerCall("scheduledImport.stop")
    return
  }
  ;(await local()).stopScheduledImport()
}

export async function scanAndImport(
  project: WikiProject,
  importPath: string,
  options: { confirmRemovals?: boolean; filters?: SourceFileFilters } = {},
): Promise<ScanResult> {
  if (inWorker()) {
    return workerCall<ScanResult>(
      "scheduledImport.scan",
      {
        project: projectRef(project),
        importPath,
        confirmRemovals: options.confirmRemovals === true,
        ...(options.filters ? { filters: options.filters } : {}),
      },
      SCAN_TIMEOUT_MS,
    )
  }
  return (await local()).scanAndImport(project, importPath, options)
}

/** Pause or resume the watched folder's timer (the Activity page); saved like the settings do. */
export async function setScheduledImportEnabled(project: WikiProject, enabled: boolean): Promise<ScheduledImportConfig> {
  const next = { ...useWikiStore.getState().scheduledImportConfig, enabled }
  await saveScheduledImportConfig(project.path, next)
  useWikiStore.getState().setScheduledImportConfig(next)
  // The scheduler also covers other projects, so it keeps running; a disabled config is skipped.
  await startScheduledImport(project, next)
  return next
}
