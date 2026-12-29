/** The app window's way to the watched folder; the background worker runs its timer and scans. */
import { workerCall } from "@/commands/worker"
import { saveScheduledImportConfig } from "@/lib/project-store"
import type { ScanResult } from "@/lib/scheduled-import"
import { useWikiStore, type ScheduledImportConfig, type SourceFileFilters } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"

/** A scan copies files and may remove sources; that can take a while on a large folder. */
const SCAN_TIMEOUT_MS = 30 * 60_000

const projectRef = (project: WikiProject) => ({ id: project.id, name: project.name, path: project.path })

/** Asks the background worker to start the watched-folder timer with these settings. */
export async function startScheduledImport(project: WikiProject, config: ScheduledImportConfig): Promise<void> {
  await workerCall("scheduledImport.start", { project: projectRef(project), config })
}

/** Asks the background worker to stop the watched-folder timer. */
export async function stopScheduledImport(): Promise<void> {
  await workerCall("scheduledImport.stop")
}

/** Asks the worker to scan the folder now and copy new or changed files into the project. Removals only happen when they are confirmed. */
export async function scanAndImport(
  project: WikiProject,
  importPath: string,
  options: { confirmRemovals?: boolean; filters?: SourceFileFilters } = {},
): Promise<ScanResult> {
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

/** Pause or resume the watched folder's timer (the Activity page); saved like the settings do. */
export async function setScheduledImportEnabled(project: WikiProject, enabled: boolean): Promise<ScheduledImportConfig> {
  const next = { ...useWikiStore.getState().scheduledImportConfig, enabled }
  await saveScheduledImportConfig(project.path, next)
  useWikiStore.getState().setScheduledImportConfig(next)
  // The scheduler also covers other projects, so it keeps running; a disabled config is skipped.
  await startScheduledImport(project, next)
  return next
}
