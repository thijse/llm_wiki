/**
 * The activities shown on the Activity page, and pure helpers that turn the run record into what a
 * card shows. An activity is a kind of work; it often matches one plugin, but not always.
 */
import { sameProject, type RunProgress, type RunRecord } from "@/lib/runs"
import type { ActivityCategoryTag } from "@/lib/plugins/manifest"
import type { WorkerStatus } from "@/commands/worker"

export type { ActivityCategoryTag }

export type ActivityId =
  | "source-folder"
  | "ingest"
  | "scheduled-import"
  | "lint"
  | "duplicate-scan"
  | "list-builder"
  | "source-list-linker"
  | "people-name-resolver"
  | "hub-review"

/** In the order the page shows them. */
export const ACTIVITY_IDS: ActivityId[] = [
  "source-folder",
  "ingest",
  "scheduled-import",
  "lint",
  "duplicate-scan",
  "list-builder",
  "source-list-linker",
  "people-name-resolver",
  "hub-review",
]

export const ACTIVITY_CATEGORY_TAGS: readonly ActivityCategoryTag[] = [
  "connector",
  "content-generation",
  "librarian",
  "maintenance",
]

export const BUILTIN_ACTIVITY_TAGS: Record<ActivityId, ActivityCategoryTag[]> = {
  "source-folder": ["connector", "maintenance"],
  ingest: ["content-generation"],
  "scheduled-import": ["connector"],
  lint: ["maintenance"],
  "duplicate-scan": ["maintenance"],
  "list-builder": ["content-generation", "librarian"],
  "source-list-linker": ["librarian"],
  "people-name-resolver": ["librarian"],
  "hub-review": ["librarian", "maintenance"],
}

/** True when an activity's tags include the chosen filter tag, or when the filter is "all". */
export function matchesActivityTagFilter(
  tags: readonly ActivityCategoryTag[] | undefined,
  filter: ActivityCategoryTag | "all",
): boolean {
  if (filter === "all") return true
  return Boolean(tags && tags.includes(filter))
}

/** The parts of the ingest queue's summary the ingest card uses. */
export interface QueueCounts {
  pending: number
  processing: number
  failed: number
  cancelled: number
  userPaused: boolean
  blockedOnLlmConfig: boolean
}

export interface QueueControls {
  /** Shown under the card's status line; null when the queue is empty and running. */
  line: { waiting: number; working: number; stopped: number; paused: boolean } | null
  canPause: boolean
  canResume: boolean
  /** Failed or cancelled sources can be tried again. */
  canRetry: boolean
}

/** Works out the ingest card's queue line and which of the pause, resume and retry buttons apply. */
export function queueControls(q: QueueCounts): QueueControls {
  const active = q.pending + q.processing
  const stopped = q.failed + q.cancelled
  const paused = q.userPaused || q.blockedOnLlmConfig
  return {
    line: active > 0 || stopped > 0 || paused ? { waiting: q.pending, working: q.processing, stopped, paused } : null,
    canPause: active > 0 && !paused,
    canResume: paused,
    canRetry: stopped > 0,
  }
}

/** A start that takes longer than this is shown as a problem. */
export const WORKER_START_GRACE_MS = 2 * 60_000

export interface WorkerWarning {
  state: WorkerStatus["state"]
  lastError: string | null
  nextRetryAtMs: number | null
}

/**
 * The Activity page warns when the background worker is on but not running: work that needs it
 * waits until it is back.
 */
export function workerWarning(status: WorkerStatus | null, downSince: number | null, now = Date.now()): WorkerWarning | null {
  if (!status || status.state === "ready") return null
  const startingTooLong = downSince !== null && now - downSince >= WORKER_START_GRACE_MS
  if (status.state === "starting" && !startingTooLong) return null
  return { state: status.state, lastError: status.lastError, nextRetryAtMs: status.nextRetryAtMs ?? null }
}

/** The watched folder's timer as the card shows it. */
export function watchedFolderTimer(config: { enabled: boolean; path: string; interval: number }): "no-folder" | "off" | "on" {
  if (!config.path) return "no-folder"
  return config.enabled && config.interval > 0 ? "on" : "off"
}

export interface ActivitySummary {
  /** The newest run, running or not. */
  latest?: RunRecord
  running?: RunRecord
  /** Finished runs, newest first, without `latest`. */
  earlier: RunRecord[]
  /** Set when the newest finished run failed, was interrupted, or needs the user. */
  attention?: "failed" | "interrupted" | "needs-you"
}

/**
 * Picks out one activity's runs in this project, newest first, and flags the newest finished run when it
 * failed, was interrupted or needs the user. Nothing is flagged while a run is still going.
 */
export function summarizeActivity(runs: RunRecord[], activity: string, projectPath: string): ActivitySummary {
  const own = runs
    .filter((run) => run.activity === activity && sameProject(run.projectPath, projectPath))
    .sort((a, b) => b.startedAt - a.startedAt)
  const running = own.find((run) => run.state === "running")
  const latest = own[0]
  const lastFinished = own.find((run) => run.state !== "running")
  let attention: ActivitySummary["attention"]
  if (!running && lastFinished) {
    if (lastFinished.needsAttention) attention = "needs-you"
    else if (lastFinished.state === "failed") attention = "failed"
    else if (lastFinished.state === "interrupted") attention = "interrupted"
  }
  return { latest, running, earlier: own.filter((run) => run !== latest), attention }
}

/** Activities whose newest run, finished after `seenAt`, needs a look: for the side bar's count. */
export function attentionCount(runs: RunRecord[], projectPath: string, seenAt: number): number {
  const pluginActivities = Array.from(
    new Set(runs.filter((r) => r.activity.startsWith("plugin:")).map((r) => r.activity)),
  )
  const allActivities: string[] = [...ACTIVITY_IDS, ...pluginActivities]
  return allActivities.filter((activity) => {
    const summary = summarizeActivity(runs, activity, projectPath)
    const finished = summary.latest
    return Boolean(summary.attention && finished?.endedAt && finished.endedAt > seenAt)
  }).length
}

/** Running runs of other projects (the worker also works on projects that are not open). */
export function otherProjectRuns(runs: RunRecord[], projectPath: string): RunRecord[] {
  return runs.filter((run) => run.state === "running" && !sameProject(run.projectPath, projectPath))
}

/** The share done, from 0 to 1, or null when the total is unknown. */
export function progressShare(progress?: RunProgress): number | null {
  if (!progress?.total || progress.total <= 0) return null
  return Math.min(1, Math.max(0, progress.done / progress.total))
}

/** How long a run took, or has taken so far when it has not ended. Never below zero. */
export function durationMs(run: RunRecord, now = Date.now()): number {
  return Math.max(0, (run.endedAt ?? now) - run.startedAt)
}

/** "45 s", "3 min", "1 h 5 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`
}

/** The last folder name of a project path, to label runs of other projects. */
export function projectLabel(projectPath: string): string {
  const parts = projectPath.replace(/\\/g, "/").replace(/\/+$/, "").split("/")
  return parts[parts.length - 1] || projectPath
}

/** A link's path made absolute inside the project. */
export function resolveRefPath(projectPath: string, path: string): string {
  const normalized = path.replace(/\\/g, "/")
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/")) return normalized
  return `${projectPath.replace(/\\/g, "/").replace(/\/+$/, "")}/${normalized.replace(/^\/+/, "")}`
}
