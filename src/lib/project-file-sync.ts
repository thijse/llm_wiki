/**
 * Change detection: reacts to files that were added, changed, moved or removed in a project
 * (raw sources are queued for import, removed sources are cleaned up). It runs in the background
 * worker when that is on, otherwise in the app window; see project-file-sync-client.ts.
 */
import { listen, type Unlisten } from "@/commands/host"
import {
  invalidateProjectFileSnapshotPaths,
  rescanProjectFiles,
  startProjectFileWatcher,
  stopProjectFileWatcher,
  type FileSyncPayload,
} from "@/commands/file-sync"
import { normalizePath } from "@/lib/path-utils"
import { wikiPageIdFromPath } from "@/lib/embedding"
import type { WikiProject } from "@/types/wiki"
import type { SourceWatchConfig } from "@/stores/wiki-store"
import type { FileChangeTask } from "@/commands/file-sync"
import {
  cleanupDeletedWikiPages,
  deleteSourceFiles,
  enqueueSourceIngest,
  folderContextForSourcePath,
  isIngestableSourcePath,
  migrateSourcePath,
} from "@/lib/source-lifecycle"
import { isPathAllowedBySourceWatch, normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { getRecentProjects, loadSourceWatchConfig } from "@/lib/project-store"
import { ingestQueue, runs, settings, workspace, type FileSyncState } from "@/ports"

/** The open project's id; undefined before the worker has the settings. */
function currentProjectId(): string | undefined {
  try {
    return settings().project?.id
  } catch {
    return undefined
  }
}

/** Passes the change detection state on to the window, for the Activity page. */
function report(state: FileSyncState): void {
  workspace().fileSyncState(state)
}

let unlistenQueue: Unlisten | null = null
let unlistenChanged: Unlisten | null = null
let startSeq = 0
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let pendingRefreshPaths = new Set<string>()
let pendingChangeTasks = new Map<string, FileChangeTask>()
let activeSourceWatchConfig = normalizeSourceWatchConfig()
let handledChangeTaskKeys = new Set<string>()
let allProjectsTimer: ReturnType<typeof setInterval> | null = null
let allProjectsRunId = 0
let allProjectsScanning = false
let allProjectsActiveProject: WikiProject | null = null
const ALL_PROJECTS_SCAN_INTERVAL_MS = 60_000

/** Starts watching the open project's files and handles the changes found since the last run. A later start or stop makes an unfinished start quietly give up. */
export async function startProjectFileSync(
  project: WikiProject,
  sourceWatchConfig?: SourceWatchConfig,
): Promise<void> {
  await stopProjectFileSync()
  const seq = ++startSeq
  activeSourceWatchConfig = normalizeSourceWatchConfig(sourceWatchConfig)
  report({ running: true, lastError: null })

  unlistenQueue = await listen<FileSyncPayload>("file-sync://queue-updated", (event) => {
    if (event.payload.projectId !== currentProjectId()) return
    report({ tasks: event.payload.tasks })
  })

  unlistenChanged = await listen<FileSyncPayload>("file-sync://changed", (event) => {
    if (event.payload.projectId !== currentProjectId()) return
    scheduleRefreshAfterFileChanges(event.payload.tasks)
  })

  try {
    const result = await startProjectFileWatcher(project.id, normalizePath(project.path), activeSourceWatchConfig)
    if (seq !== startSeq || project.id !== currentProjectId()) return
    const startupChangedTasks = mergeChangeTasks([
      ...result.changedTasks,
      ...pendingChangeTasks.values(),
    ].filter((task) => task.projectId === project.id))
      .filter((task) => !handledChangeTaskKeys.has(changeTaskKey(task)))
    pendingRefreshPaths.clear()
    pendingChangeTasks.clear()
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    report({ tasks: result.queue.tasks })
    if (startupChangedTasks.length > 0) {
      const paths = [...new Set(startupChangedTasks.map((task) => task.path))]
      await processFileChangeBatch(project, paths, startupChangedTasks)
    }
  } catch (err) {
    unlistenQueue?.()
    unlistenChanged?.()
    unlistenQueue = null
    unlistenChanged = null
    report({ lastError: String(err) })
    throw err
  } finally {
    if (seq === startSeq) {
      report({ running: false })
    }
  }
}

/** Stops watching the open project's files and drops the changes still waiting to be handled. */
export async function stopProjectFileSync(): Promise<void> {
  startSeq++
  unlistenQueue?.()
  unlistenChanged?.()
  unlistenQueue = null
  unlistenChanged = null
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  pendingRefreshPaths.clear()
  pendingChangeTasks.clear()
  handledChangeTaskKeys.clear()
  report({ clear: true })
  try {
    await stopProjectFileWatcher()
  } catch {
    // App startup/project switching should not fail just because a stale
    // watcher has already been dropped by the backend.
  }
}

/** Checks the other recent projects for changed files now and then once a minute. */
export function startAllProjectFileSync(activeProject: WikiProject): void {
  stopAllProjectFileSync()
  allProjectsActiveProject = activeProject
  const runId = ++allProjectsRunId
  void scanInactiveProjects(activeProject, runId)
  allProjectsTimer = setInterval(() => {
    void scanInactiveProjects(activeProject, runId)
  }, ALL_PROJECTS_SCAN_INTERVAL_MS)
}

/** Stops the regular check of the other recent projects. */
export function stopAllProjectFileSync(): void {
  allProjectsRunId += 1
  allProjectsActiveProject = null
  if (allProjectsTimer) {
    clearInterval(allProjectsTimer)
    allProjectsTimer = null
  }
}

/** Rescans each recent project other than the open one that has source watching on, and queues its changes. Only one scan runs at a time. */
async function scanInactiveProjects(activeProject: WikiProject, runId: number): Promise<void> {
  if (allProjectsScanning || runId !== allProjectsRunId) return
  allProjectsScanning = true
  try {
    const recents = await getRecentProjects()
    const seen = new Set<string>([activeProject.id])
    const seenPaths = new Set<string>([normalizePath(activeProject.path)])
    for (const project of recents) {
      if (runId !== allProjectsRunId) return
      const projectPath = normalizePath(project.path)
      if (seen.has(project.id) || seenPaths.has(projectPath)) continue
      seen.add(project.id)
      seenPaths.add(projectPath)
      try {
        const config = normalizeSourceWatchConfig(await loadSourceWatchConfig(project.id))
        if (!config.enabled) continue
        const result = await rescanProjectFiles(
          project.id,
          projectPath,
          config,
          true,
        )
        if (runId !== allProjectsRunId) return
        if (result.changedTasks.length > 0) {
          const paths = [...new Set(result.changedTasks.map((task) => task.path))]
          await processFileChangeBatch(project, paths, result.changedTasks, config, false)
        }
      } catch (err) {
        console.warn(`[file-sync] failed to scan inactive project ${project.path}:`, err)
      }
    }
  } finally {
    allProjectsScanning = false
    const latestProject = allProjectsActiveProject
    const latestRunId = allProjectsRunId
    if (runId !== latestRunId && latestProject && allProjectsTimer) {
      void scanInactiveProjects(latestProject, latestRunId)
    }
  }
}

/** Rescans all files of the project, handles the changes, and returns the changed paths. */
export async function rescanProjectFileSync(
  project: WikiProject,
  sourceWatchConfig?: SourceWatchConfig,
): Promise<string[]> {
  const config = normalizeSourceWatchConfig(sourceWatchConfig ?? settings().sourceWatchConfig)
  activeSourceWatchConfig = config

  const result = await rescanProjectFiles(project.id, normalizePath(project.path), config)
  if (currentProjectId() !== project.id) return []
  report({ tasks: result.queue.tasks })
  const paths = [...new Set(result.changedTasks.map((task) => task.path))]
  if (result.changedTasks.length > 0) {
    await processFileChangeBatch(project, paths, result.changedTasks)
  } else {
    await refreshAfterFileChanges(project, [])
  }
  return paths
}

/** "Check now" on the Sources folder card: a rescan of the project's files, recorded as a run. */
export async function checkSourcesNow(project: WikiProject): Promise<void> {
  const run = runs().start({
    activity: "source-folder",
    projectPath: normalizePath(project.path),
    trigger: "manual check",
    step: "Checking the project's files for new or changed sources",
  })
  try {
    const changed = await rescanProjectFileSync(project)
    if (changed.length > 0) {
      runs().log(run, `New, changed or removed files: ${changed.length}`, {
        refs: changed.slice(0, 100).map((path) => ({ kind: "source" as const, path })),
      })
    }
    runs().update(run, { stats: { changed: changed.length } })
    runs().finish(run, {
      state: "done",
      step: changed.length === 0
        ? "No new or changed files"
        : `${changed.length} new, changed or removed file(s); new and changed sources are queued`,
    })
  } catch (err) {
    runs().finish(run, { state: "failed", step: "Check failed", error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

/** Collects reported changes and handles them together after a short pause, so a burst of changes is processed once. */
function scheduleRefreshAfterFileChanges(tasks: FileChangeTask[]): void {
  for (const task of tasks) {
    pendingRefreshPaths.add(task.path)
    pendingChangeTasks.set(task.path, task)
  }
  if (refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    const project = settings().project
    if (!project) {
      pendingRefreshPaths.clear()
      pendingChangeTasks.clear()
      return
    }
    const tasks = mergeChangeTasks([...pendingChangeTasks.values()])
      .filter((task) => !handledChangeTaskKeys.has(changeTaskKey(task)))
    const paths = tasks.length > 0
      ? [...new Set(tasks.map((task) => task.path))]
      : [...pendingRefreshPaths]
    pendingRefreshPaths.clear()
    pendingChangeTasks.clear()
    void processFileChangeBatch(project, paths, tasks)
  }, 250)
}

/** Removes repeated copies of the same change. */
function mergeChangeTasks(tasks: FileChangeTask[]): FileChangeTask[] {
  const byKey = new Map<string, FileChangeTask>()
  for (const task of tasks) {
    byKey.set(changeTaskKey(task), task)
  }
  return [...byKey.values()]
}

/** Builds a key for one version of a change, used to skip changes that were already handled. */
function changeTaskKey(task: FileChangeTask): string {
  const version = task.updatedAt ?? task.createdAt ?? 0
  return task.id
    ? `${task.id}:${version}`
    : `${task.projectId}:${task.path}:${task.kind}:${version}`
}

/** Handles a batch of changes: moves source records for moved files, cleans up after deleted files, queues new and changed sources, and refreshes the window. */
async function processFileChangeBatch(
  project: WikiProject,
  paths: string[],
  tasks: FileChangeTask[],
  sourceWatchConfig: SourceWatchConfig = activeSourceWatchConfig,
  refreshActiveProject = true,
): Promise<void> {
  for (const task of tasks) {
    handledChangeTaskKeys.add(changeTaskKey(task))
  }
  if (handledChangeTaskKeys.size > 4096) {
    handledChangeTaskKeys = new Set([...handledChangeTaskKeys].slice(-2048))
  }
  if (!refreshActiveProject) {
    const deletedSources = tasks
      .filter((task) => task.kind === "deleted" && isRawSourcePathForCascade(task.path))
      .map((task) => task.path)
    await ingestQueue().discardInactiveProjectTasksForSources(project.id, project.path, deletedSources)
  }
  const movedTaskIds = await migrateUnchangedSourceMoves(project, tasks)
  const remainingTasks = tasks.filter((task) => !movedTaskIds.has(task.id))
  await cleanupDeletedFiles(project, remainingTasks)
  await enqueueRawSourceChanges(project, remainingTasks, sourceWatchConfig, refreshActiveProject)
  if (refreshActiveProject) await refreshAfterFileChanges(project, paths)
}

/** Finds sources that were moved without changes (one deleted and one created file with the same content) and moves their records. Returns the ids of those changes. */
async function migrateUnchangedSourceMoves(
  project: WikiProject,
  tasks: FileChangeTask[],
): Promise<Set<string>> {
  const moved = new Set<string>()
  const createdByHash = new Map<string, FileChangeTask[]>()
  const deletedByHash = new Map<string, FileChangeTask[]>()
  for (const task of tasks) {
    if (!isRawSourcePathForCascade(task.path)) continue
    if (task.kind === "created" && task.hashAfter && (task.size ?? 0) >= 32) {
      const matches = createdByHash.get(task.hashAfter) ?? []
      matches.push(task)
      createdByHash.set(task.hashAfter, matches)
    } else if (task.kind === "deleted" && task.hashBefore && (task.size ?? 0) >= 32) {
      const matches = deletedByHash.get(task.hashBefore) ?? []
      matches.push(task)
      deletedByHash.set(task.hashBefore, matches)
    }
  }

  for (const [hash, deletedMatches] of deletedByHash) {
    const createdMatches = createdByHash.get(hash)
    // Content identity only proves a move when both sides are unique.
    if (deletedMatches.length !== 1 || createdMatches?.length !== 1) continue
    const deleted = deletedMatches[0]
    const created = createdMatches[0]
    try {
      await migrateSourcePath(project.path, deleted.path, created.path)
      moved.add(deleted.id)
      moved.add(created.id)
    } catch (err) {
      console.error("[file-sync] failed to migrate unchanged source move:", err)
      // The hash pair still proves this is a move. Suppress destructive
      // delete/create fallback after a transactional migration rollback;
      // surface the failure so the user can retry with a manual rescan.
      moved.add(deleted.id)
      moved.add(created.id)
      report({
        lastError: `Failed to migrate moved source metadata: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
  return moved
}

/** Tells the window which files changed. */
async function refreshAfterFileChanges(project: WikiProject, relativePaths: string[]): Promise<void> {
  // The window refreshes its file tree and reloads the open file when it changed.
  await workspace().filesChanged(normalizePath(project.path), { bumpDataVersion: true, paths: relativePaths })
}

/** Queues new and changed source files for import when automatic import is on. If queueing fails for another project, the files are marked to be found again on the next scan. */
async function enqueueRawSourceChanges(
  project: WikiProject,
  tasks: FileChangeTask[],
  sourceWatchConfig: SourceWatchConfig,
  activeProject: boolean,
): Promise<void> {
  const config = normalizeSourceWatchConfig(sourceWatchConfig)
  if (!config.enabled || !config.autoIngest) return

  const candidates = tasks
    .filter((task) => task.projectId === project.id)
    .filter((task) => task.kind === "created" || task.kind === "modified")
    .map((task) => task.path)
    .filter(isIngestableRawSource)

  const paths = candidates.filter((rel) => isPathAllowedBySourceWatch(rel, config))

  if (paths.length === 0) return

  try {
    if (activeProject) {
      await enqueueSourceIngest(project, paths, settings().llmConfig, {
        parsingConcurrency: config.parsingConcurrency,
      })
    } else {
      await ingestQueue().enqueueInactiveProjectBatch(
        project.id,
        project.path,
        paths.map((sourcePath) => ({
          sourcePath,
          folderContext: folderContextForSourcePath(sourcePath),
        })),
      )
    }
  } catch (err) {
    console.error("[file-sync] failed to enqueue raw source ingest:", err)
    if (!activeProject) {
      try {
        await invalidateProjectFileSnapshotPaths(project.path, paths)
      } catch (invalidateErr) {
        console.error("[file-sync] failed to schedule background ingest retry:", invalidateErr)
      }
    }
  }
}

/** Tells whether the path is a file under raw/sources that can be imported. */
function isIngestableRawSource(relativePath: string): boolean {
  const path = normalizePath(relativePath)
  if (!path.startsWith("raw/sources/")) return false
  return isIngestableSourcePath(path)
}

/** Cleans up after deleted source files and wiki pages, such as the pages built from a deleted source. */
async function cleanupDeletedFiles(project: WikiProject, tasks: FileChangeTask[]): Promise<void> {
  const deleted = tasks
    .filter((task) => task.projectId === project.id && task.kind === "deleted")
    .map((task) => normalizePath(task.path))

  if (deleted.length === 0) return

  const rawSources = deleted.filter(isRawSourcePathForCascade)
  const wikiPages = deleted.filter(isWikiPageForCascade)

  let deletedWikiIds = new Set<string>()
  if (rawSources.length > 0) {
    try {
      const result = await deleteSourceFiles(project.path, rawSources, {
        fileAlreadyDeleted: true,
        logReason: rawSources.length === 1 ? "external delete" : "external batch delete",
      })
      deletedWikiIds = new Set(
        result.deletedWikiPaths.map((path) => wikiPageIdFromPath(project.path, path)),
      )
    } catch (err) {
      console.error("[file-sync] failed to clean deleted raw sources:", err)
    }
  }

  const wikiPagesToClean = wikiPages.filter(
    (path) => !deletedWikiIds.has(wikiPageIdFromPath(project.path, path)),
  )
  if (wikiPagesToClean.length > 0) {
    try {
      await cleanupDeletedWikiPages(project.path, wikiPagesToClean)
    } catch (err) {
      console.error("[file-sync] failed to clean deleted wiki pages:", err)
    }
  }
}

/** Tells whether deleting this path should clean up after a source: a file under raw/sources that is not hidden and not in a .cache folder. */
function isRawSourcePathForCascade(relativePath: string): boolean {
  const path = normalizePath(relativePath)
  if (!path.startsWith("raw/sources/")) return false
  if (path.includes("/.cache/")) return false
  const fileName = path.split("/").pop() ?? ""
  return Boolean(fileName && !fileName.startsWith("."))
}

/** Tells whether deleting this path should clean up after a wiki page: a markdown page outside wiki/media, other than the index, log or overview. */
function isWikiPageForCascade(relativePath: string): boolean {
  const path = normalizePath(relativePath)
  const lower = path.toLowerCase()
  if (!lower.startsWith("wiki/") || !lower.endsWith(".md")) return false
  const name = lower.split("/").pop()
  if (name === "index.md" || name === "log.md" || name === "overview.md") {
    return false
  }
  return !lower.startsWith("wiki/media/")
}
