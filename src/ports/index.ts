/**
 * What the workflow code (ingest and later other background work) needs from its surroundings.
 * The screen installs implementations backed by its stores; the worker installs its own.
 * Workflow code imports these accessors instead of the screen's stores.
 */
import type { ActivityItem } from "@/stores/activity-store"
import type { ChatState } from "@/stores/chat-store"
import type { WikiState } from "@/stores/wiki-store"
import type { ReviewItem } from "@/lib/review-items"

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
>

export type NewActivityItem = Omit<ActivityItem, "id" | "createdAt">
export type ActivityUpdate = Partial<Pick<ActivityItem, "status" | "detail" | "filesWritten">>

export interface ActivityPort {
  addItem(item: NewActivityItem): string
  updateItem(id: string, updates: ActivityUpdate): void
  appendDetail(id: string, text: string): void
  getItem(id: string): ActivityItem | undefined
}

export type NewReviewItem = Omit<ReviewItem, "id" | "resolved" | "createdAt">

export interface ReviewsPort {
  addItems(items: NewReviewItem[]): void
  /** The review list of `projectPath` was rewritten on disk (for example after a page was deleted). */
  replaced(projectPath: string, items: ReviewItem[]): void
}

export interface WorkspacePort {
  filesChanged(projectPath: string, options?: { bumpDataVersion?: boolean }): Promise<void>
  /** The ingest queue of `projectPath` became empty after processing work. */
  queueDrained(projectPath: string, signal: AbortSignal): Promise<void>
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

export interface WorkflowPorts {
  /** A current snapshot; call it again instead of keeping the result. */
  settings(): WorkflowSettings
  activity: ActivityPort
  reviews: ReviewsPort
  workspace: WorkspacePort
  /** A current snapshot of the chat; absent outside the screen. */
  chat?: () => ChatPort
}

// One set per process: kept on globalThis so a fresh copy of this module (vi.resetModules) sees it too.
declare global {
  var __llmWikiWorkflowPorts: WorkflowPorts | undefined
}

export function installWorkflowPorts(ports: WorkflowPorts): void {
  globalThis.__llmWikiWorkflowPorts = ports
}

function ports(): WorkflowPorts {
  const installed = globalThis.__llmWikiWorkflowPorts
  if (!installed) {
    throw new Error("No workflow ports installed: call installWorkflowPorts() at start-up")
  }
  return installed
}

export function settings(): WorkflowSettings {
  return ports().settings()
}

export function activity(): ActivityPort {
  return ports().activity
}

export function reviews(): ReviewsPort {
  return ports().reviews
}

export function workspace(): WorkspacePort {
  return ports().workspace
}

export function chat(): ChatPort {
  const get = ports().chat
  if (!get) throw new Error("The chat-driven ingest is only available in the app window")
  return get()
}
