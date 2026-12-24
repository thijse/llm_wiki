/**
 * The activities shown on the Activity page, and pure helpers that turn the run record into what a
 * card shows. An activity is a kind of work; it often matches one plugin, but not always.
 */
import { sameProject, type RunProgress, type RunRecord } from "@/lib/runs"

export type ActivityId = "ingest" | "scheduled-import" | "lint" | "duplicate-scan"

/** In the order the page shows them. */
export const ACTIVITY_IDS: ActivityId[] = ["ingest", "scheduled-import", "lint", "duplicate-scan"]

export interface ActivitySummary {
  /** The newest run, running or not. */
  latest?: RunRecord
  running?: RunRecord
  /** Finished runs, newest first, without `latest`. */
  earlier: RunRecord[]
  /** Set when the newest finished run failed, was interrupted, or needs the user. */
  attention?: "failed" | "interrupted" | "needs-you"
}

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
  return ACTIVITY_IDS.filter((activity) => {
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
