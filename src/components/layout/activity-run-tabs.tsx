/**
 * The tabs at the top of the activity panel. The first tab holds the ingest queue and file changes; every
 * other activity that is running now (a plugin import, a librarian, lint) gets a tab of its own, which goes
 * away when its run ends. A run tab shows what the run is doing, how far it is, its latest log lines and a
 * Stop button when the run can be stopped.
 */
import { Loader2, Square } from "lucide-react"
import { useTranslation } from "react-i18next"
import { progressShare } from "@/lib/activities"
import { sameProject, type RunRecord } from "@/lib/runs"
import { stopRun } from "@/lib/window-runs"

/** The tab id of the ingest queue; run tabs use the run id. */
export const QUEUE_TAB = "queue"

const LOG_LINES_SHOWN = 8

/** Returns the runs that get their own tab: running, in this project, and not the ingest queue itself. */
export function runsWithOwnTab(runs: readonly RunRecord[], projectPath: string | undefined): RunRecord[] {
  if (!projectPath) return []
  return runs
    .filter((r) => r.state === "running" && r.activity !== "ingest" && sameProject(r.projectPath, projectPath))
    .sort((a, b) => a.startedAt - b.startedAt)
}

/** A short name for a run's tab, from the activity's translated name or the plugin id. */
function useRunName(): (run: RunRecord) => string {
  const { t } = useTranslation()
  return (run) => {
    const fallback = run.activity.startsWith("plugin:") ? run.activity.slice("plugin:".length) : run.activity
    return t(`activityPage.activities.${run.activity}.name`, { defaultValue: fallback })
  }
}

interface TabStripProps {
  runs: readonly RunRecord[]
  selected: string
  onSelect: (tab: string) => void
}

/** Draws the row of tabs; it is only shown when at least one run has a tab. */
export function ActivityTabStrip({ runs, selected, onSelect }: TabStripProps) {
  const { t } = useTranslation()
  const runName = useRunName()
  const tabClass = (active: boolean) =>
    `flex max-w-40 shrink-0 items-center gap-1 rounded-t px-2 py-1 text-[10px] ${
      active ? "bg-background font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50"
    }`
  return (
    <div role="tablist" className="flex gap-0.5 overflow-x-auto border-b px-2 pt-1">
      <button type="button" role="tab" aria-selected={selected === QUEUE_TAB} className={tabClass(selected === QUEUE_TAB)} onClick={() => onSelect(QUEUE_TAB)}>
        {t("activity.queueTab")}
      </button>
      {runs.map((run) => (
        <button
          key={run.id}
          type="button"
          role="tab"
          aria-selected={selected === run.id}
          className={tabClass(selected === run.id)}
          onClick={() => onSelect(run.id)}
          title={runName(run)}
        >
          <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
          <span className="truncate">{runName(run)}</span>
        </button>
      ))}
    </div>
  )
}

/** The content of one run's tab: its current step, a progress bar, the latest log lines and Stop. */
export function RunTabContent({ run }: { run: RunRecord }) {
  const { t } = useTranslation()
  const share = progressShare(run.progress)
  const lines = run.log.slice(-LOG_LINES_SHOWN)
  return (
    <div className="space-y-1.5 px-3 py-2 text-[10px]">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{run.step ?? t("activity.runStarted")}</span>
        {run.progress?.total ? (
          <span className="shrink-0 text-muted-foreground">
            {t("activity.queueCompleteCount", { done: run.progress.done, total: run.progress.total })}
          </span>
        ) : null}
        {run.stoppable && (
          <button
            type="button"
            onClick={() => void stopRun(run.id).catch((err: unknown) => console.error("[activity-panel] Stop failed:", err))}
            className="flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-destructive hover:bg-destructive/10"
          >
            <Square className="h-2.5 w-2.5" />
            {t("activity.stopRun")}
          </button>
        )}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        {share === null ? (
          <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
        ) : (
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.round(share * 100)}%` }} />
        )}
      </div>
      {lines.length > 0 && (
        <ul className="space-y-0.5">
          {lines.map((line, index) => (
            <li
              key={`${line.at}-${index}`}
              className={`truncate ${line.level === "warn" ? "text-amber-600 dark:text-amber-400" : line.level === "error" ? "text-destructive" : "text-muted-foreground"}`}
              title={line.text}
            >
              <span className="mr-1.5">{new Date(line.at).toLocaleTimeString()}</span>
              {line.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
