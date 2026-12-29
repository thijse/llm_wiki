/**
 * The app window's way to change detection (project-file-sync.ts): the background worker watches
 * the project's files and handles the changes.
 */
import { workerCall } from "@/commands/worker"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useFileSyncStore } from "@/stores/file-sync-store"
import type { WikiProject } from "@/types/wiki"

/** A rescan reads every file of the project; that can take a while on a large project. */
const RESCAN_TIMEOUT_MS = 30 * 60_000

const projectRef = (project: WikiProject) => ({ id: project.id, name: project.name, path: project.path })

/** The worker checks changes against the open project and its settings: send them first. */
async function workerCallWithSettings<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  await pushSettingsToWorker()
  return workerCall<T>(method, params, timeoutMs)
}

/** The worker uses the store's watch config; callers put the new config there first. */
export async function startProjectFileSync(project: WikiProject): Promise<void> {
  await workerCallWithSettings("fileSync.start", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
}

/** Stops watching the open project's files and clears the list of changes shown in the window. */
export async function stopProjectFileSync(): Promise<void> {
  // The worker sends the same, but it may be down; the window must not show the old project's list.
  useFileSyncStore.getState().clear()
  await workerCall("fileSync.stop")
}

/** Also watch the other recent projects (checked every minute). */
export async function startAllProjectFileSync(activeProject: WikiProject): Promise<void> {
  await workerCallWithSettings("fileSync.startAll", { project: projectRef(activeProject) })
}

/** Stops watching the other recent projects. */
export async function stopAllProjectFileSync(): Promise<void> {
  await workerCall("fileSync.stopAll")
}

/** Looks for changes the watcher missed; returns the changed paths. */
export async function rescanProjectFileSync(project: WikiProject): Promise<string[]> {
  return workerCallWithSettings<string[]>("fileSync.rescan", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
}

/** "Check now" on the Activity page. */
export async function checkSourcesNow(project: WikiProject): Promise<void> {
  await workerCallWithSettings("fileSync.check", { project: projectRef(project) }, RESCAN_TIMEOUT_MS)
}
