/**
 * What the workflow code (ingest and later other background work) needs from its surroundings.
 * The screen installs implementations backed by its stores; the worker installs its own.
 * Workflow code imports these accessors instead of the screen's stores.
 */
import type { ActivityItem } from "@/stores/activity-store"
import type { ChatState } from "@/stores/chat-store"
import type { WikiState } from "@/stores/wiki-store"
import type { ReviewItem, ReviewOp } from "@/lib/review-items"
import type { RunFinish, RunLogLine, RunStart, RunUpdate } from "@/lib/runs"
import type { FileChangeTask } from "@/commands/file-sync"
import type { ResearchTask } from "@/stores/research-store"

export type WorkflowSettings = Pick<
  WikiState,
  | "project"
  | "llmConfig"
  | "providerConfigs"
  | "taskModelRouting"
  | "projectLlmOverride"
  | "customLlmPresets"
  | "embeddingConfig"
  | "multimodalConfig"
  | "mineruConfig"
  | "outputLanguage"
  | "sourceWatchConfig"
  | "proxyConfig"
  | "searchApiConfig"
>

export type NewActivityItem = Omit<ActivityItem, "id" | "createdAt">
export type ActivityUpdate = Partial<Pick<ActivityItem, "status" | "detail" | "filesWritten">>

export interface ActivityPort {
  addItem(item: NewActivityItem): string
  updateItem(id: string, updates: ActivityUpdate): void
  appendDetail(id: string, text: string): void
  getItem(id: string): ActivityItem | undefined
}

export type { NewReviewItem } from "@/lib/review-items"

export interface ReviewsPort {
  /** Changes the review list of `projectPath`, whether or not it is the open project. */
  apply(projectPath: string, ops: ReviewOp[]): Promise<void>
  /** The current review list of `projectPath`. */
  list(projectPath: string): Promise<ReviewItem[]>
}

/** What change detection tells the window about the open project's file watcher. */
export interface FileSyncState {
  running?: boolean
  lastError?: string | null
  tasks?: FileChangeTask[]
  /** Forget the list and the error: the watcher stopped. */
  clear?: boolean
}

export interface WorkspacePort {
  /** Files of `projectPath` changed; `paths` (relative to the project) lets the window reload the open file. */
  filesChanged(projectPath: string, options?: { bumpDataVersion?: boolean; paths?: string[] }): Promise<void>
  /** The file watcher's status for the open project changed. */
  fileSyncState(state: FileSyncState): void
  /** The ingest queue of `projectPath` became empty after processing work. */
  queueDrained(projectPath: string, signal: AbortSignal, completedCount?: number): Promise<void>
  /** The watched folder of `projectPath` was scanned; the settings keep the time (only the window writes settings). */
  scheduledImportScanned(projectPath: string, lastScan: number): Promise<void>
}

/** The part of the chat store used by the chat-driven ingest. Only the screen has one. */
export type ChatPort = Pick<
  ChatState,
  | "setMode"
  | "setIngestSource"
  | "clearMessages"
  | "setStreaming"
  | "addMessage"
  | "appendStreamToken"
  | "finalizeStream"
  | "ingestSource"
  | "messages"
>

/** Reports a piece of background work for the Activity page. Never throws. */
export interface RunsPort {
  /** Returns the new run's id. */
  start(run: Omit<RunStart, "id" | "at">): string
  update(id: string, update: RunUpdate): void
  log(id: string, text: string, options?: Pick<RunLogLine, "level" | "refs">): void
  /** Makes the run stoppable from the Activity page; forgotten when the run finishes. */
  onStop(id: string, stop: () => void): void
  finish(id: string, finish: Omit<RunFinish, "at">): void
}

/** The ingest queue calls that shared workflow code makes. */
export interface IngestQueuePort {
  enqueueBatch(projectId: string, files: Array<{ sourcePath: string; folderContext: string }>): Promise<string[]>
  enqueueInactiveProjectBatch(
    projectId: string,
    projectPath: string,
    files: Array<{ sourcePath: string; folderContext: string }>,
  ): Promise<string[]>
  discardTasksForSources(sourcePaths: readonly string[]): Promise<number>
  discardInactiveProjectTasksForSources(projectId: string, projectPath: string, sourcePaths: readonly string[]): Promise<number>
}

/** The deep research tasks the research panel shows. */
export interface ResearchPort {
  /** A current snapshot; call it again instead of keeping the result. */
  tasks(): readonly ResearchTask[]
  update(taskId: string, patch: Partial<ResearchTask>): void
}

export interface WorkflowPorts {
  /** A current snapshot; call it again instead of keeping the result. */
  settings(): WorkflowSettings
  activity: ActivityPort
  reviews: ReviewsPort
  runs: RunsPort
  workspace: WorkspacePort
  research: ResearchPort
  /** A current snapshot of the chat; absent outside the screen. */
  chat?: () => ChatPort
  /** The ingest queue: the worker's own, or in the window a client that asks the worker. */
  ingestQueue: IngestQueuePort
}

// One set per process: kept on globalThis so a fresh copy of this module (vi.resetModules) sees it too.
declare global {
  var __llmWikiWorkflowPorts: WorkflowPorts | undefined
}

/** Sets the ports for this process; the window and the worker each call it once at start-up. */
export function installWorkflowPorts(ports: WorkflowPorts): void {
  globalThis.__llmWikiWorkflowPorts = ports
}

/** Returns the installed ports, or throws when start-up has not installed them yet. */
function ports(): WorkflowPorts {
  const installed = globalThis.__llmWikiWorkflowPorts
  if (!installed) {
    throw new Error("No workflow ports installed: call installWorkflowPorts() at start-up")
  }
  return installed
}

/** Returns a fresh snapshot of the workflow settings from the installed ports. */
export function settings(): WorkflowSettings {
  return ports().settings()
}

/** Returns the port for adding and updating items in the activity list. */
export function activity(): ActivityPort {
  return ports().activity
}

/** Returns the port for the review items that wait for the user. */
export function reviews(): ReviewsPort {
  return ports().reviews
}

/** Returns the port that records workflow runs. */
export function runs(): RunsPort {
  return ports().runs
}

/** Returns the port for the open project and its files. */
export function workspace(): WorkspacePort {
  return ports().workspace
}

/** Returns the port for the deep research tasks. */
export function research(): ResearchPort {
  return ports().research
}

/** Returns the ingest queue port: the worker's own queue, or in the window a client that asks the worker. */
export function ingestQueue(): IngestQueuePort {
  return ports().ingestQueue
}

/** Returns the chat port, or throws when called outside the app window, where there is no chat. */
export function chat(): ChatPort {
  const get = ports().chat
  if (!get) throw new Error("The chat-driven ingest is only available in the app window")
  return get()
}
