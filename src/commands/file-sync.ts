/**
 * Window-side calls for the file watcher in the Rust core. The watcher notices files that are added,
 * changed or deleted in a project's source folders and keeps them in a queue of change tasks.
 *
 * The queue is stored in the project, so it survives a restart. These calls start and stop the watcher,
 * rescan the folders, and let the user retry or drop a task.
 */
import { invoke } from "./host"
import type { SourceWatchConfig } from "@/stores/wiki-store"

export type FileChangeKind = "created" | "modified" | "deleted"
export type FileChangeStatus = "pending" | "processing" | "done" | "failed" | "superseded"

export interface FileChangeTask {
  id: string
  projectId: string
  path: string
  kind: FileChangeKind
  status: FileChangeStatus
  hashBefore?: string | null
  hashAfter?: string | null
  size?: number | null
  mtimeMs?: number | null
  createdAt: number
  updatedAt: number
  retryCount: number
  error?: string | null
  needsRerun: boolean
}

export interface FileChangeQueue {
  version: number
  tasks: FileChangeTask[]
}

export interface FileChangeRescanResult {
  queue: FileChangeQueue
  changedTasks: FileChangeTask[]
}

export interface FileSyncPayload {
  projectId: string
  tasks: FileChangeTask[]
}

/** `sourceWatchConfig` must be normalized (`normalizeSourceWatchConfig`); the Rust side expects every field. */
export function startProjectFileWatcher(
  projectId: string,
  projectPath: string,
  sourceWatchConfig: SourceWatchConfig,
): Promise<FileChangeRescanResult> {
  return invoke<FileChangeRescanResult>("start_project_file_watcher", {
    projectId,
    projectPath,
    sourceWatchConfig,
  })
}

/** Stops the file watcher of the open project (Rust command `stop_project_file_watcher`). */
export function stopProjectFileWatcher(): Promise<void> {
  return invoke<void>("stop_project_file_watcher")
}

/** `sourceWatchConfig` must be normalized, as for `startProjectFileWatcher`. */
export function rescanProjectFiles(
  projectId: string,
  projectPath: string,
  sourceWatchConfig: SourceWatchConfig,
  watchRootsOnly = false,
): Promise<FileChangeRescanResult> {
  return invoke<FileChangeRescanResult>("rescan_project_files", {
    projectId,
    projectPath,
    sourceWatchConfig,
    watchRootsOnly,
  })
}

/** Removes these project-relative paths from the watcher's saved file list, so the next rescan treats them as new. */
export function invalidateProjectFileSnapshotPaths(
  projectPath: string,
  paths: string[],
): Promise<void> {
  return invoke<void>("invalidate_project_file_snapshot_paths", { projectPath, paths })
}

/** Reads the project's current queue of file change tasks (Rust command `get_file_change_queue`). */
export function getFileChangeQueue(projectPath: string): Promise<FileChangeQueue> {
  return invoke<FileChangeQueue>("get_file_change_queue", { projectPath })
}

/** Sets a task back to pending with a fresh retry count, processes the queue again and returns the new queue. */
export function retryFileChangeTask(
  projectId: string,
  projectPath: string,
  taskId: string,
): Promise<FileChangeQueue> {
  return invoke<FileChangeQueue>("retry_file_change_task", { projectId, projectPath, taskId })
}

/** Removes a task from the queue without processing it and returns the new queue. */
export function ignoreFileChangeTask(
  projectId: string,
  projectPath: string,
  taskId: string,
): Promise<FileChangeQueue> {
  return invoke<FileChangeQueue>("ignore_file_change_task", { projectId, projectPath, taskId })
}
