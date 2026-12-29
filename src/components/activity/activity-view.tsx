/**
 * The Activity page. It shows one card for each kind of background work (built-in activities and installed
 * plugins), with its status, progress, last run and a log of earlier runs, and lets the user filter the
 * cards by category.
 *
 * From a card the user can start, stop or pause the work, or open its settings. A warning banner appears
 * when the background worker is down, with a button to restart it.
 */
import { useEffect, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDashed,
  CircleSlash,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
  XCircle,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  ACTIVITY_CATEGORY_TAGS,
  ACTIVITY_IDS,
  BUILTIN_ACTIVITY_TAGS,
  durationMs,
  formatDuration,
  matchesActivityTagFilter,
  otherProjectRuns,
  progressShare,
  projectLabel,
  queueControls,
  resolveRefPath,
  summarizeActivity,
  watchedFolderTimer,
  workerWarning,
  type ActivityCategoryTag,
  type ActivityId,
  type ActivitySummary,
  type WorkerWarning,
} from "@/lib/activities"
import type { RunRecord, RunRef } from "@/lib/runs"
import { stopRun } from "@/lib/window-runs"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import {
  getQueueSummary,
  pauseProcessing,
  resumeProcessing,
  retryAllStoppedTasks,
  subscribeIngestQueue,
} from "@/lib/ingest-queue-client"
import { requestSettingsSection } from "@/lib/settings-nav"
import {
  getAutomationRuntimeStates,
  getAutomationTriggers,
  listInstalledPlugins,
  runInstalledPlugin,
  subscribePluginChanges,
  type ActivityTriggerConfig,
  type ActivityTriggerRuntimeState,
} from "@/lib/plugin-client"
import {
  inferPluginTags,
  isPluginEnabledForProject,
  type InstalledPluginSummary,
} from "@/lib/plugins/manifest"
import { describeTriggerParts } from "@/lib/plugins/trigger-schedule"
import { workerRestart } from "@/commands/worker"
import { useWorkerStatusStore } from "@/stores/worker-status-store"
import { useRunStore } from "@/stores/run-store"
import { useWikiStore } from "@/stores/wiki-store"

/** Picks the icon for a card: a spinner while running, otherwise one that matches how the last run ended. */
function StatusIcon({ summary }: { summary: ActivitySummary }) {
  const base = "h-5 w-5 shrink-0"
  if (summary.running) return <Loader2 className={`${base} animate-spin text-blue-500`} />
  if (summary.attention === "needs-you") return <AlertCircle className={`${base} text-amber-500`} />
  switch (summary.latest?.state) {
    case "done":
      return <CheckCircle2 className={`${base} text-emerald-500`} />
    case "failed":
      return <XCircle className={`${base} text-red-500`} />
    case "interrupted":
      return <AlertTriangle className={`${base} text-amber-500`} />
    case "stopped":
      return <CircleSlash className={`${base} text-muted-foreground`} />
    default:
      return <CircleDashed className={`${base} text-muted-foreground`} />
  }
}

/** Shows how far a running job is; when the total is unknown it shows a pulsing bar instead. */
function ProgressBar({ run }: { run: RunRecord }) {
  const share = progressShare(run.progress)
  return (
    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
      {share === null ? (
        <div className="h-full w-1/3 animate-pulse rounded-full bg-blue-500/60" />
      ) : (
        <div className="h-full rounded-full bg-blue-500 transition-all" style={{ width: `${Math.round(share * 100)}%` }} />
      )}
    </div>
  )
}

/** A link to a file named in a run's log; clicking it opens the file in the preview. */
function RefLink({ projectPath, refItem }: { projectPath: string; refItem: RunRef }) {
  const openPathInPreview = useWikiStore((s) => s.openPathInPreview)
  const name = refItem.label ?? refItem.path.split("/").pop() ?? refItem.path
  return (
    <button
      type="button"
      className="min-w-0 truncate text-left text-primary underline-offset-2 hover:underline"
      title={refItem.path}
      onClick={() => openPathInPreview(resolveRefPath(projectPath, refItem.path))}
    >
      {name}
    </button>
  )
}

/** Lists the log lines of one run with their times, colouring warnings and errors and linking named files. */
export function RunLog({ run }: { run: RunRecord }) {
  const { t } = useTranslation()
  return (
    <div className="text-xs">
      <p className="font-medium">
        <span className="mr-2 font-normal text-muted-foreground">{new Date(run.startedAt).toLocaleTimeString()}</span>
        {run.trigger ? t("activityPage.runHeader", { trigger: run.trigger }) : t("activityPage.runHeaderPlain")}
      </p>
      {run.log.length === 0 ? (
        <p className="ml-4 mt-1 text-muted-foreground">{t("activityPage.noLog")}</p>
      ) : (
        <ul className="ml-4 mt-1 space-y-1.5 border-l pl-3">
          {run.log.map((line, index) => (
            <li key={`${line.at}-${index}`}>
              <p className={line.level === "warn" ? "text-amber-600 dark:text-amber-400" : line.level === "error" ? "text-red-600" : ""}>
                <span className="mr-2 text-muted-foreground">{new Date(line.at).toLocaleTimeString()}</span>
                {line.text}
              </p>
              {line.refs && line.refs.length > 0 && (
                <div className="mt-0.5 grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-4 gap-y-0.5 pl-4">
                  {line.refs.map((refItem) => (
                    <RefLink key={refItem.path} projectPath={run.projectPath} refItem={refItem} />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

interface CardProps {
  activity: string
  summary: ActivitySummary
  tags?: ActivityCategoryTag[]
  titleOverride?: string
  descriptionOverride?: string
  onRunNow?: () => void
  runNowDisabled?: boolean
  onOpenSettings?: () => void
  /** The label of the link button; defaults to "Settings". */
  openLabelKey?: string
  /** The label of the start button; defaults to "Run now". */
  runNowLabelKey?: string
  /** Shown when the start button is disabled. */
  runNowHintKey?: string
  /** Extra lines under the status line, for example the queue. */
  notes?: string[]
  /** Extra buttons next to the start button, for example Pause. */
  extraButtons?: { key: string; label: string; onClick: () => void; icon?: ReactNode }[]
}

/**
 * One card on the Activity page with the status line and action buttons. Clicking it opens the details:
 * the last run's state, duration and numbers, its log and a short list of earlier runs.
 */
function ActivityCard({
  activity,
  summary,
  tags = [],
  titleOverride,
  descriptionOverride,
  onRunNow,
  runNowDisabled,
  onOpenSettings,
  openLabelKey,
  runNowLabelKey,
  runNowHintKey,
  notes = [],
  extraButtons = [],
}: CardProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { latest, running } = summary
  const lastRun = latest ? new Date(latest.endedAt ?? latest.startedAt).toLocaleString() : t("activityPage.never")
  const statusLine = running
    ? [running.step, running.progress?.total ? t("activityPage.progress", { done: running.progress.done, total: running.progress.total }) : undefined]
        .filter(Boolean)
        .join(" · ")
    : latest
      ? latest.step ?? t(`activityPage.state.${latest.state}`)
      : t("activityPage.noRuns")

  return (
    <div className="rounded-lg border bg-card">
      <div className="flex items-start gap-2 p-3">
      <button type="button" className="flex min-w-0 flex-1 items-start gap-3 text-left" onClick={() => setOpen(!open)}>
        <StatusIcon summary={summary} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{titleOverride ?? t(`activityPage.activities.${activity}.name`)}</span>
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-normal text-muted-foreground"
                >
                  {t(`activityPage.tags.${tag}`)}
                </span>
              ))}
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">
              {running ? t("activityPage.workingSince", { time: new Date(running.startedAt).toLocaleTimeString() }) : t("activityPage.lastRun", { date: lastRun })}
            </span>
          </div>
          <p className="text-sm text-muted-foreground">{descriptionOverride ?? t(`activityPage.activities.${activity}.description`)}</p>
          <p className="mt-1 truncate text-sm">{statusLine}</p>
          {notes.map((note) => (
            <p key={note} className="truncate text-sm text-muted-foreground">{note}</p>
          ))}
          {running && <ProgressBar run={running} />}
          {!running && latest?.needsAttention && <p className="mt-1 text-sm text-amber-600 dark:text-amber-400">{latest.needsAttention}</p>}
          {!running && latest?.error && <p className="mt-1 truncate text-sm text-red-600" title={latest.error}>{latest.error}</p>}
        </div>
        {open ? <ChevronUp className="h-5 w-5 shrink-0 text-muted-foreground" /> : <ChevronDown className="h-5 w-5 shrink-0 text-muted-foreground" />}
      </button>
      {extraButtons.map((button) => (
        <Button key={button.key} size="sm" variant="outline" className="shrink-0" onClick={button.onClick}>
          {button.icon}
          {button.label}
        </Button>
      ))}
      {running?.stoppable && (
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => {
            stopRun(running.id).catch((err: unknown) => console.error("[Activity] Stop failed:", err))
          }}
        >
          <Square className="mr-1 h-3.5 w-3.5" />
          {t("activityPage.stop")}
        </Button>
      )}
      {onRunNow && !running && (
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={onRunNow}
          disabled={runNowDisabled}
          title={runNowDisabled && runNowHintKey ? t(runNowHintKey) : undefined}
        >
          <Play className="mr-1 h-3.5 w-3.5" />
          {t(runNowLabelKey ?? "activityPage.runNow")}
        </Button>
      )}
      </div>
      {open && (
        <div className="space-y-3 border-t p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {latest && (
              <>
                <span className="rounded bg-muted px-2 py-0.5">{t(`activityPage.state.${latest.state}`)}</span>
                <span className="rounded bg-muted px-2 py-0.5">{t("activityPage.duration", { duration: formatDuration(durationMs(latest)) })}</span>
                {latest.trigger && <span className="rounded bg-muted px-2 py-0.5">{t("activityPage.trigger", { trigger: latest.trigger })}</span>}
                {Object.entries(latest.stats ?? {}).map(([name, value]) => (
                  <span key={name} className="rounded bg-muted px-2 py-0.5">
                    {t(`activityPage.stats.${name}`, { defaultValue: name })}: {value}
                  </span>
                ))}
              </>
            )}
            <span className="flex-1" />
            {runNowDisabled && runNowHintKey && <span className="text-muted-foreground">{t(runNowHintKey)}</span>}
            {onOpenSettings && (
              <Button size="sm" variant="ghost" onClick={onOpenSettings}>
                {t(openLabelKey ?? "activityPage.settings")}
              </Button>
            )}
          </div>
          {latest && <RunLog run={latest} />}
          {summary.earlier.length > 0 && (
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">{t("activityPage.earlierRuns")}</p>
              <ul className="space-y-0.5 text-xs text-muted-foreground">
                {summary.earlier.slice(0, 10).map((run) => (
                  <li key={run.id}>
                    {new Date(run.startedAt).toLocaleString()} · {t(`activityPage.state.${run.state}`)} · {formatDuration(durationMs(run))}
                    {run.step ? ` · ${run.step}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** Collects the runs, the ingest queue, the plugins and their triggers for the open project and feeds them to the page. */
export function ActivityView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const scheduledImportConfig = useWikiStore((s) => s.scheduledImportConfig)
  const sourceWatchConfig = useWikiStore((s) => s.sourceWatchConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const runs = useRunStore((s) => s.runs)
  const markSeen = useRunStore((s) => s.markSeen)
  const [queue, setQueue] = useState(() => getQueueSummary())
  const [plugins, setPlugins] = useState<InstalledPluginSummary[]>([])
  const [triggers, setTriggers] = useState<Record<string, ActivityTriggerConfig>>({})
  const [runtimeStates, setRuntimeStates] = useState<Record<string, ActivityTriggerRuntimeState>>({})
  const workerStatus = useWorkerStatusStore((s) => s.status)
  const workerDownSince = useWorkerStatusStore((s) => s.downSince)
  const warning = workerWarning(workerStatus, workerDownSince)

  useEffect(() => {
    markSeen()
  }, [markSeen, runs])

  useEffect(() => subscribeIngestQueue(() => setQueue(getQueueSummary())), [])

  useEffect(() => {
    if (workerStatus?.state !== "ready") {
      setPlugins([])
      setTriggers({})
      setRuntimeStates({})
      return
    }
    const refresh = () => {
      listInstalledPlugins()
        .then((list) => setPlugins(list))
        .catch((err: unknown) => console.warn("[Activity] Failed to load plugins:", err))
      getAutomationTriggers()
        .then((map) => setTriggers(map))
        .catch(() => undefined)
      if (project?.path) {
        getAutomationRuntimeStates(project.path)
          .then((map) => setRuntimeStates(map))
          .catch(() => undefined)
      }
    }
    refresh()
    return subscribePluginChanges(refresh)
  }, [workerStatus?.state, workerStatus?.generation, project?.path, runs.length])

  if (!project) return <ActivityPageContent runs={runs} />

  const openSettings = (section: string, pluginId?: string) => () => {
    requestSettingsSection(section, pluginId)
    setActiveView("settings")
  }
  const activityDisplayName = (targetId: string): string => {
    if (targetId.startsWith("plugin:")) {
      const pid = targetId.slice("plugin:".length)
      const found = plugins.find((p) => p.manifest.id === pid)
      return found ? found.manifest.name : pid
    }
    return t(`activityPage.activities.${targetId}.name`, { defaultValue: targetId })
  }
  const triggerNotesFor = (targetId: string): string[] => {
    const tr = triggers[targetId]
    const parts = describeTriggerParts(tr, activityDisplayName)
    const state = runtimeStates[targetId]
    if (
      tr?.afterIngest?.enabled &&
      tr.afterIngest.minNewItems > 1 &&
      state &&
      state.pendingIngestedItems > 0
    ) {
      parts.push(
        t("settings.sections.activity.pendingIngestState", {
          current: state.pendingIngestedItems,
          target: tr.afterIngest.minNewItems,
        }),
      )
    }
    return parts
  }
  const runLint = () => {
    import("@/lib/lint-run")
      .then(({ runLintPass }) => runLintPass(project.path))
      .catch((err: unknown) => console.error("[Activity] Lint failed:", err))
  }
  const runBuiltInLibrarian = (id: "list-builder" | "source-list-linker" | "people-name-resolver" | "hub-review") => () => {
    import("@/lib/librarian-client")
      .then(({ runLibrarian }) => runLibrarian(project.path, id, "manual"))
      .catch((err: unknown) => console.error(`[Activity] Librarian ${id} failed:`, err))
  }
  const scanWatchedFolder = () => {
    import("@/lib/scheduled-import-client")
      .then(({ scanAndImport }) => scanAndImport(project, scheduledImportConfig.path, { filters: scheduledImportConfig.filters }))
      .catch((err: unknown) => console.error("[Activity] Watched folder scan failed:", err))
  }
  const checkSources = () => {
    import("@/lib/project-file-sync-client")
      .then(({ checkSourcesNow }) => checkSourcesNow(project))
      .catch((err: unknown) => console.error("[Activity] Source check failed:", err))
  }
  const scanDuplicates = () => {
    import("@/lib/dedup-scan")
      .then(({ startDuplicateScan }) => startDuplicateScan(project.path))
      .catch((err: unknown) => console.error("[Activity] Duplicate scan failed:", err))
  }
  const setWatchedFolderTimer = (enabled: boolean) => () => {
    import("@/lib/scheduled-import-client")
      .then(({ setScheduledImportEnabled }) => setScheduledImportEnabled(project, enabled))
      .catch((err: unknown) => console.error("[Activity] Changing the watched folder timer failed:", err))
  }
  const retryStopped = () => {
    retryAllStoppedTasks().catch((err: unknown) => console.error("[Activity] Retry failed:", err))
  }

  const controls = queueControls(queue)
  const queueNote = controls.line
    ? [
        t("activityPage.queueLine", { waiting: controls.line.waiting, working: controls.line.working }),
        controls.line.stopped > 0 ? t("activityPage.queueStopped", { count: controls.line.stopped }) : null,
        controls.line.paused ? t("activityPage.paused") : null,
      ].filter(Boolean).join(" · ")
    : null
  const ingestButtons: NonNullable<CardProps["extraButtons"]> = []
  if (controls.canPause) ingestButtons.push({ key: "pause", label: t("activityPage.pause"), onClick: pauseProcessing, icon: <Pause className="mr-1 h-3.5 w-3.5" /> })
  if (controls.canResume) ingestButtons.push({ key: "resume", label: t("activityPage.resume"), onClick: resumeProcessing, icon: <Play className="mr-1 h-3.5 w-3.5" /> })
  if (controls.canRetry) ingestButtons.push({ key: "retry", label: t("activityPage.retry"), onClick: retryStopped, icon: <RotateCcw className="mr-1 h-3.5 w-3.5" /> })

  const timer = watchedFolderTimer(scheduledImportConfig)
  const watchedButtons: NonNullable<CardProps["extraButtons"]> =
    timer === "on"
      ? [{ key: "pause", label: t("activityPage.pauseTimer"), onClick: setWatchedFolderTimer(false), icon: <Pause className="mr-1 h-3.5 w-3.5" /> }]
      : timer === "off"
        ? [{ key: "resume", label: t("activityPage.resumeTimer"), onClick: setWatchedFolderTimer(true), icon: <Play className="mr-1 h-3.5 w-3.5" /> }]
        : []

  const actions: CardActions = {
    "source-folder": {
      onRunNow: checkSources,
      runNowLabelKey: "activityPage.checkNow",
      onOpenSettings: openSettings("activity", "source-folder"),
      notes: [t(sourceWatchConfig.enabled ? "activityPage.watchOn" : "activityPage.watchOff")],
    },
    ingest: {
      onOpenSettings: openSettings("activity", "ingest"),
      notes: queueNote ? [queueNote] : [],
      extraButtons: [
        ...ingestButtons,
        { key: "sources", label: t("activityPage.openSources"), onClick: () => setActiveView("sources") },
      ],
    },
    "scheduled-import": {
      onRunNow: scanWatchedFolder,
      runNowDisabled: timer === "no-folder",
      runNowHintKey: "activityPage.needsFolder",
      onOpenSettings: openSettings("activity", "scheduled-import"),
      notes: [timer === "on" ? t("activityPage.timerOn", { minutes: scheduledImportConfig.interval }) : timer === "off" ? t("activityPage.timerOff") : t("activityPage.needsFolder")],
      extraButtons: watchedButtons,
    },
    lint: {
      onRunNow: runLint,
      onOpenSettings: openSettings("activity", "lint"),
      extraButtons: [
        { key: "findings", label: t("activityPage.openFindings"), onClick: () => setActiveView("lint") },
      ],
    },
    "duplicate-scan": {
      onRunNow: scanDuplicates,
      runNowDisabled: !hasUsableLlm(llmConfig),
      runNowHintKey: "activityPage.needsModel",
      onOpenSettings: openSettings("activity", "duplicate-scan"),
      extraButtons: [
        { key: "findings", label: t("activityPage.openFindings"), onClick: () => setActiveView("duplicates") },
      ],
    },
    "list-builder": {
      onRunNow: runBuiltInLibrarian("list-builder"),
      onOpenSettings: openSettings("activity", "list-builder"),
      notes: triggerNotesFor("list-builder"),
    },
    "source-list-linker": {
      onRunNow: runBuiltInLibrarian("source-list-linker"),
      onOpenSettings: openSettings("activity", "source-list-linker"),
      notes: triggerNotesFor("source-list-linker"),
    },
    "hub-review": {
      onRunNow: runBuiltInLibrarian("hub-review"),
      runNowDisabled: !hasUsableLlm(llmConfig),
      runNowHintKey: "activityPage.needsModel",
      onOpenSettings: openSettings("activity", "hub-review"),
      notes: triggerNotesFor("hub-review"),
      extraButtons: [
        { key: "findings", label: t("activityPage.openFindings"), onClick: () => setActiveView("review") },
      ],
    },
    "people-name-resolver": {
      onRunNow: runBuiltInLibrarian("people-name-resolver"),
      onOpenSettings: openSettings("activity", "people-name-resolver"),
      notes: triggerNotesFor("people-name-resolver"),
      extraButtons: [
        {
          key: "findings",
          label: t("activityPage.openFindings"),
          onClick: () => setActiveView("people-review"),
        },
      ],
    },
  }

  const pluginCards: PluginCardItem[] = plugins.map((plugin) => {
    const activityKey = `plugin:${plugin.manifest.id}`
    const enabledHere = isPluginEnabledForProject(plugin, project.path)
    const previewCmd = plugin.manifest.commands.find((c) => c.preview)
    const extraButtons: NonNullable<CardProps["extraButtons"]> = []
    if (enabledHere && previewCmd) {
      extraButtons.push({
        key: "preview",
        label: t("activityPage.preview"),
        onClick: () => {
          runInstalledPlugin({
            pluginId: plugin.manifest.id,
            projectPath: project.path,
            command: previewCmd.id,
            dryRun: true,
            trigger: "preview",
          }).catch((err: unknown) => console.error("[Activity] Plugin preview failed:", err))
        },
      })
    }
    const disabledNote = !plugin.enabled
      ? t("activityPage.pluginDisabled")
      : !enabledHere
        ? t("settings.sections.plugins.disabledProjectNote")
        : null
    const cardNotes = [
      ...(disabledNote ? [disabledNote] : []),
      ...triggerNotesFor(activityKey),
    ]
    return {
      activity: activityKey,
      tags: inferPluginTags(plugin.manifest),
      title: `${plugin.manifest.name} (v${plugin.manifest.version})`,
      description: plugin.manifest.description ?? plugin.manifest.id,
      onRunNow: () => {
        runInstalledPlugin({
          pluginId: plugin.manifest.id,
          projectPath: project.path,
          trigger: "manual",
          checkHealthFirst: plugin.manifest.healthCheck,
        }).catch((err: unknown) => console.error("[Activity] Plugin run failed:", err))
      },
      runNowDisabled: !enabledHere,
      runNowHintKey: !enabledHere ? "activityPage.pluginDisabled" : undefined,
      onOpenSettings: openSettings("activity", activityKey),
      notes: cardNotes,
      extraButtons,
    }
  })

  return (
    <ActivityPageContent
      projectPath={project.path}
      runs={runs}
      actions={actions}
      plugins={pluginCards}
      workerWarning={warning}
      onRestartWorker={restartWorker}
    />
  )
}

/** Asks the app to restart the background worker; a failure is only written to the console. */
function restartWorker(): void {
  workerRestart().catch((err: unknown) => console.error("[Activity] Restarting the background worker failed:", err))
}

/** Warns that the background worker is not running, with its last error, the next retry time and a restart button. */
function WorkerWarningBanner({ warning, onRestart }: { warning: WorkerWarning; onRestart?: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{t("activityPage.workerDown.title")}</p>
        <p className="text-muted-foreground">{t("activityPage.workerDown.explanation")}</p>
        {warning.lastError && <p className="truncate text-xs text-muted-foreground" title={warning.lastError}>{warning.lastError}</p>}
        {warning.nextRetryAtMs && (
          <p className="text-xs text-muted-foreground">
            {t("activityPage.workerDown.nextTry", { time: new Date(warning.nextRetryAtMs).toLocaleTimeString() })}
          </p>
        )}
      </div>
      {onRestart && (
        <Button size="sm" variant="outline" className="shrink-0" onClick={onRestart}>
          <RotateCcw className="mr-1 h-3.5 w-3.5" />
          {t("activityPage.workerDown.restart")}
        </Button>
      )}
    </div>
  )
}

type CardActions = Partial<Record<ActivityId, Omit<CardProps, "activity" | "summary">>>

export interface PluginCardItem {
  activity: string
  tags?: ActivityCategoryTag[]
  title: string
  description: string
  onRunNow?: () => void
  runNowDisabled?: boolean
  runNowHintKey?: string
  onOpenSettings?: () => void
  notes?: string[]
  extraButtons?: CardProps["extraButtons"]
}

/**
 * Draws the Activity page from the data it is given: the category filter, the built-in and plugin cards,
 * and the runs that belong to other projects. Kept apart from the data loading so it can be tested alone.
 */
export function ActivityPageContent({
  projectPath,
  runs,
  actions = {},
  plugins = [],
  workerWarning: warning = null,
  onRestartWorker,
  initialTagFilter = "all",
}: {
  projectPath?: string
  runs: RunRecord[]
  actions?: CardActions
  plugins?: PluginCardItem[]
  workerWarning?: WorkerWarning | null
  onRestartWorker?: () => void
  initialTagFilter?: ActivityCategoryTag | "all"
}) {
  const { t } = useTranslation()
  const [selectedTag, setSelectedTag] = useState<ActivityCategoryTag | "all">(initialTagFilter)
  if (!projectPath) {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("activityPage.noProject")}</div>
  }
  const elsewhere = otherProjectRuns(runs, projectPath)
  const totalCount = ACTIVITY_IDS.length + plugins.length
  const countForTag = (tag: ActivityCategoryTag) =>
    ACTIVITY_IDS.filter((id) => matchesActivityTagFilter(BUILTIN_ACTIVITY_TAGS[id], tag)).length +
    plugins.filter((p) => matchesActivityTagFilter(p.tags, tag)).length

  const visibleBuiltins = ACTIVITY_IDS.filter((id) =>
    matchesActivityTagFilter(BUILTIN_ACTIVITY_TAGS[id], selectedTag),
  )
  const visiblePlugins = plugins.filter((p) =>
    matchesActivityTagFilter(p.tags, selectedTag),
  )

  return (
    <div className="h-full overflow-y-auto px-6 py-5">
      <div className="w-full space-y-3">
        <div>
          <h2 className="text-lg font-semibold">{t("activityPage.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("activityPage.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={selectedTag === "all"}
            onClick={() => setSelectedTag("all")}
            className={`rounded-full border px-3 py-1 text-xs transition-colors ${
              selectedTag === "all"
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background text-muted-foreground hover:bg-muted"
            }`}
          >
            {t("activityPage.tags.all")} ({totalCount})
          </button>
          {ACTIVITY_CATEGORY_TAGS.map((tag) => {
            const count = countForTag(tag)
            const active = selectedTag === tag
            return (
              <button
                key={tag}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelectedTag(tag)}
                className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                {t(`activityPage.tags.${tag}`)} ({count})
              </button>
            )
          })}
        </div>
        {warning && <WorkerWarningBanner warning={warning} onRestart={onRestartWorker} />}
        {visibleBuiltins.map((activity) => (
          <ActivityCard
            key={activity}
            activity={activity}
            tags={BUILTIN_ACTIVITY_TAGS[activity]}
            summary={summarizeActivity(runs, activity, projectPath)}
            {...actions[activity]}
          />
        ))}
        {visiblePlugins.map((plugin) => (
          <ActivityCard
            key={plugin.activity}
            activity={plugin.activity}
            tags={plugin.tags}
            titleOverride={plugin.title}
            descriptionOverride={plugin.description}
            summary={summarizeActivity(runs, plugin.activity, projectPath)}
            onRunNow={plugin.onRunNow}
            runNowDisabled={plugin.runNowDisabled}
            runNowHintKey={plugin.runNowHintKey}
            onOpenSettings={plugin.onOpenSettings}
            notes={plugin.notes}
            extraButtons={plugin.extraButtons}
          />
        ))}
        {elsewhere.length > 0 && (
          <div className="rounded-lg border p-3">
            <p className="mb-1 text-sm font-medium">{t("activityPage.otherProjects")}</p>
            <ul className="space-y-1 text-sm">
              {elsewhere.map((run) => (
                <li key={run.id} className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                  <span className="font-medium">{projectLabel(run.projectPath)}</span>
                  <span className="text-muted-foreground">
                    {t(`activityPage.activities.${run.activity}.name`, { defaultValue: run.activity })}
                    {run.step ? ` · ${run.step}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
