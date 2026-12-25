/**
 * The app window's way to change detection (project-file-sync.ts). With the background worker on,
 * the worker watches the project's files and handles the changes; otherwise it happens here, as
 * before. The mode is chosen at start-up together with the ingest queue's.
 */
import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useFileSyncStore } from "@/stores/file-sync-store"
import type { SourceWatchConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"

/** A rescan reads every file of the project; that can take a while on a large project. */
const RESCAN_TIMEOUT_MS = 30 * 60_000

const inWorker = () => queueMode() === "worker"
const local = () => import("@/lib/project-file-sync")
const projectRef = (project: WikiProject) => ({ id: project.id, name: project.name, path: project.path })

/** The worker checks changes against the open project and its settings: send them first. */
async function workerCallWithSettings<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  await pushSettingsToWorker()
  return workerCall<T>(method, params, timeoutMs)
}

export async function startProjectFileSync(project: WikiProject, sourceWatchConfig?: SourceWatchConfig): Promise<void> {
  if (inWorker()) {
    // The worker uses the store's watch config; callers put the new config there first.
    await workerCallWithSettings("fileSync.start", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
    return
  }
  await (await local()).startProjectFileSync(project, sourceWatchConfig)
}

export async function stopProjectFileSync(): Promise<void> {
  if (inWorker()) {
    // The worker sends the same, but it may be down; the window must not show the old project's list.
    useFileSyncStore.getState().clear()
    await workerCall("fileSync.stop")
    return
  }
  await (await local()).stopProjectFileSync()
}

/** Also watch the other recent projects (checked every minute). */
export async function startAllProjectFileSync(activeProject: WikiProject): Promise<void> {
  if (inWorker()) {
    await workerCallWithSettings("fileSync.startAll", { project: projectRef(activeProject) })
    return
  }
  ;(await local()).startAllProjectFileSync(activeProject)
}

export async function stopAllProjectFileSync(): Promise<void> {
  if (inWorker()) {
    await workerCall("fileSync.stopAll")
    return
  }
  ;(await local()).stopAllProjectFileSync()
}

/** Looks for changes the watcher missed; returns the changed paths. */
export async function rescanProjectFileSync(project: WikiProject, sourceWatchConfig?: SourceWatchConfig): Promise<string[]> {
  if (inWorker()) {
    return workerCallWithSettings<string[]>("fileSync.rescan", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
  }
  return (await local()).rescanProjectFileSync(project, sourceWatchConfig)
}

/** "Check now" on the Activity page. */
export async function checkSourcesNow(project: WikiProject): Promise<void> {
  if (inWorker()) {
    await workerCallWithSettings("fileSync.check", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
    return
  }
  await (await local()).checkSourcesNow(project)
}
