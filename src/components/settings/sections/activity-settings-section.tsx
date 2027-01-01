/**
 * The Activities section of the settings. An activity is a job the app can run, built in or from a plugin, such as watching the sources folder, lint or the duplicate scan.
 * The user picks an activity from a list that can be grouped and sorted, then changes its settings and when it runs: on a timetable, every so often, or after events such as an ingest.
 * Plugins that are switched off stay out of the list; a dialog shows them and can switch them on.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Calendar, Clock, ExternalLink, FileText, FolderPlus, Plus, PlusCircle, RefreshCw, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { pickFolderDialog } from "@/commands/dialog"
import { ACTIVITY_CATEGORY_TAGS, ACTIVITY_IDS, BUILTIN_ACTIVITY_TAGS, type ActivityCategoryTag, type ActivityId } from "@/lib/activities"
import { ensureCommentHeaderOnRawJson, stringifyCommentedJson } from "@/lib/commented-json"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import {
  EXCLUDE_FILE_HEADER,
  readSourceExclusionsText,
  saveSourceExclusionsText,
} from "@/lib/source-exclusions"
import { readTriagePromptPartsText, saveTriagePromptPartsText } from "@/lib/triage-prompts"
import { readAttachmentRulesText, saveAttachmentRulesText } from "@/lib/attachment-rules"
import {
  DEDUP_WHITELIST_FILE_HEADER,
  readNotDuplicatesFileText,
  saveNotDuplicatesFileText,
} from "@/lib/dedup-storage"
import {
  DEFAULT_LINT_CONFIG,
  LINT_CONFIG_FILE_HEADER,
  loadLintConfig,
  readLintConfigFileText,
  saveLintConfig,
  saveLintConfigFileText,
  type LintConfig,
} from "@/lib/lint-config"
import {
  fetchPeopleResolverSnapshot,
  readPeopleManagedFile,
  savePeopleManagedFile,
  updatePeopleResolverConfig,
  type PeopleResolverConfig,
} from "@/lib/librarian-client"
import { DEFAULT_PEOPLE_RESOLVER_CONFIG, type AutoCreatePeopleMode } from "@/lib/people-rules"
import {
  getAutomationRuntimeStates,
  getAutomationTriggers,
  installPluginFromFolder,
  listInstalledPlugins,
  reloadInstalledPlugins,
  setAutomationTrigger,
  setPluginEnabled,
  subscribePluginChanges,
  uninstallPlugin,
  type ActivityTriggerConfig,
  type ActivityTriggerRuntimeState,
} from "@/lib/plugin-client"
import {
  inferPluginTags,
  isPluginEnabledForProject,
  type InstalledPluginSummary,
} from "@/lib/plugins/manifest"
import {
  findNeverTriggeredActivities,
  normalizeClockTime,
  type CalendarRecurrence,
  type IntervalUnit,
} from "@/lib/plugins/trigger-schedule"
import { useWikiStore } from "@/stores/wiki-store"
import type { DraftSetter, SettingsDraft } from "../settings-types"
import { AllPromptsSection } from "./all-prompts-section"
import { BackgroundWorkerCard } from "./background-worker-card"
import { CommentedJsonFileEditor } from "./commented-json-file-editor"
import { PluginDetailPanel } from "./plugins-section"
import { ScheduledImportSection } from "./scheduled-import-section"
import { SourceProcessingSection, SourceWatchSection } from "./source-watch-section"
import { IngestAiSection } from "./ingest-ai-section"

export type ActivitySettingsSubsection = ActivityId | `plugin:${string}` | "manage-plugins" | "all-prompts"

export interface ActivityNavigationItem {
  id: ActivitySettingsSubsection
  name: string
  origin: "builtin" | "plugin"
  type: ActivityCategoryTag
  status?: string
}

/**
 * Groups the activities by origin (built in or plugin) and sorts each group by type, or groups them by type and
 * sorts each group built-in first; names decide the rest. Empty groups are left out.
 */
export function groupActivityNavigation(
  items: readonly ActivityNavigationItem[],
  grouping: "origin" | "type",
  locale: string,
): { id: string; items: ActivityNavigationItem[] }[] {
  const compareNames = new Intl.Collator(locale, { numeric: true, sensitivity: "base" }).compare
  const sorted = [...items].sort((left, right) => {
    const secondary = grouping === "origin"
      ? ACTIVITY_CATEGORY_TAGS.indexOf(left.type) - ACTIVITY_CATEGORY_TAGS.indexOf(right.type)
      : Number(left.origin === "plugin") - Number(right.origin === "plugin")
    return secondary || compareNames(left.name, right.name) || left.id.localeCompare(right.id)
  })
  const groupIds = grouping === "origin" ? ["builtin", "plugin"] : ACTIVITY_CATEGORY_TAGS
  return groupIds.flatMap((id) => {
    const members = sorted.filter((item) => item[grouping] === id)
    return members.length > 0 ? [{ id, items: members }] : []
  })
}

/**
 * Splits the plugins into those shown in the activity list (switched on for this project, or the one being viewed)
 * and those that only appear in the dialog of switched-off plugins, sorted by name.
 */
export function splitPluginsForNavigation(
  plugins: readonly InstalledPluginSummary[],
  projectPath: string | undefined,
  selected: string,
  locale: string,
): { listed: InstalledPluginSummary[]; off: InstalledPluginSummary[] } {
  const compareNames = new Intl.Collator(locale, { numeric: true, sensitivity: "base" }).compare
  const listed: InstalledPluginSummary[] = []
  const off: InstalledPluginSummary[] = []
  for (const plugin of plugins) {
    const enabled = isPluginEnabledForProject(plugin, projectPath)
    if (!enabled) off.push(plugin)
    if (enabled || selected === `plugin:${plugin.manifest.id}`) listed.push(plugin)
  }
  off.sort((left, right) => compareNames(left.manifest.name, right.manifest.name))
  return { listed, off }
}

/** True for the activities whose changes are saved with the Save bar at the bottom of the settings, not by their own button. */
export function usesGlobalSettingsSaveBar(subsection: string): boolean {
  return subsection === "source-folder" || subsection === "ingest" || subsection === "scheduled-import"
}

/** Picks which activity to show first when the settings are opened with a link to a section or a plugin. */
export function resolveInitialActivitySubsection(
  requestedSection: string | null,
  requestedTarget: string | null,
): ActivitySettingsSubsection {
  if (requestedSection === "source-watch") return "source-folder"
  if (requestedSection === "scheduled-import") return "scheduled-import"
  if (requestedSection === "plugins") {
    if (requestedTarget) {
      return requestedTarget.startsWith("plugin:")
        ? (requestedTarget as `plugin:${string}`)
        : `plugin:${requestedTarget}`
    }
    return "manage-plugins"
  }
  if (requestedTarget) {
    if (ACTIVITY_IDS.includes(requestedTarget as ActivityId)) {
      return requestedTarget as ActivityId
    }
    if (requestedTarget === "manage-plugins") return "manage-plugins"
    if (requestedTarget === "all-prompts") return "all-prompts"
    if (requestedTarget.startsWith("plugin:")) return requestedTarget as `plugin:${string}`
    return `plugin:${requestedTarget}`
  }
  return "ingest"
}

interface TriggerCandidate {
  id: string
  label: string
}

const INTERVAL_UNITS: readonly IntervalUnit[] = ["seconds", "minutes", "hours", "days", "weeks"]
const RECURRENCE_OPTIONS: readonly CalendarRecurrence[] = ["daily", "weekdays", "weekly", "monthly"]
const WEEKDAY_INDICES = [0, 1, 2, 3, 4, 5, 6] as const

/** Lets the user choose when an activity runs: at set times, every so often, or after events. Shows when it last ran. */
function AutomationTriggersCard({
  targetId,
  candidates,
  initialTrigger,
  runtimeState,
  builtInAfterIngest = false,
  onSaved,
}: {
  targetId: string
  candidates: readonly TriggerCandidate[]
  initialTrigger?: ActivityTriggerConfig
  runtimeState?: ActivityTriggerRuntimeState
  builtInAfterIngest?: boolean
  onSaved: (next: Record<string, ActivityTriggerConfig>) => void
}) {
  const { t } = useTranslation()

  const [intervalEnabled, setIntervalEnabled] = useState(false)
  const [intervalEvery, setIntervalEvery] = useState(15)
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>("minutes")

  const [calendarEnabled, setCalendarEnabled] = useState(false)
  const [calendarRecurrence, setCalendarRecurrence] = useState<CalendarRecurrence>("daily")
  const [calendarDaysOfWeek, setCalendarDaysOfWeek] = useState<number[]>([1])
  const [calendarDayOfMonth, setCalendarDayOfMonth] = useState(1)
  const [calendarTimes, setCalendarTimes] = useState<string[]>(["09:00"])
  const [newTimeInput, setNewTimeInput] = useState("13:00")
  const [calendarCatchUp, setCalendarCatchUp] = useState(true)

  const [onStartup, setOnStartup] = useState(false)
  const [afterIngestEnabled, setAfterIngestEnabled] = useState(builtInAfterIngest)
  const [afterIngestMin, setAfterIngestMin] = useState(1)
  const [onSourceAccepted, setOnSourceAccepted] = useState(false)
  const [onPagesChangedEnabled, setOnPagesChangedEnabled] = useState(false)
  const [onPagesChangedMin, setOnPagesChangedMin] = useState(1)
  const [onReviewResolved, setOnReviewResolved] = useState(false)

  const [afterSet, setAfterSet] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const serializedTrigger = JSON.stringify(initialTrigger ?? {})

  useEffect(() => {
    const tr = initialTrigger ?? {}
    const iv = tr.interval ?? (tr.everyMinutes && tr.everyMinutes > 0
      ? { enabled: true, every: tr.everyMinutes, unit: "minutes" as const }
      : undefined)
    setIntervalEnabled(iv?.enabled === true)
    setIntervalEvery(iv?.every ?? 15)
    setIntervalUnit(iv?.unit ?? "minutes")

    setCalendarEnabled(tr.calendar?.enabled === true)
    setCalendarRecurrence(tr.calendar?.recurrence ?? "daily")
    setCalendarDaysOfWeek(tr.calendar?.daysOfWeek && tr.calendar.daysOfWeek.length > 0 ? tr.calendar.daysOfWeek : [1])
    setCalendarDayOfMonth(tr.calendar?.dayOfMonth ?? 1)
    setCalendarTimes(tr.calendar?.times && tr.calendar.times.length > 0 ? tr.calendar.times : ["09:00"])
    setCalendarCatchUp(tr.calendar?.catchUpIfMissed ?? true)

    setOnStartup(tr.onStartup === true)
    setAfterIngestEnabled(tr.afterIngest ? tr.afterIngest.enabled : builtInAfterIngest)
    setAfterIngestMin(tr.afterIngest?.minNewItems ?? 1)
    setOnSourceAccepted(tr.onSourceAccepted === true)
    setOnPagesChangedEnabled(tr.onPagesChanged?.enabled === true)
    setOnPagesChangedMin(tr.onPagesChanged?.minChangedPages ?? 1)
    setOnReviewResolved(tr.onReviewResolved === true)

    setAfterSet(new Set(tr.afterActivities ?? []))
    setError(null)
  }, [targetId, serializedTrigger, builtInAfterIngest]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleAfter = (candidateId: string, checked: boolean) => {
    setAfterSet((prev) => {
      const next = new Set(prev)
      if (checked) next.add(candidateId)
      else next.delete(candidateId)
      return next
    })
  }

  const toggleWeekday = (dow: number) => {
    setCalendarDaysOfWeek((prev) => {
      if (prev.includes(dow)) {
        const rest = prev.filter((d) => d !== dow)
        return rest.length > 0 ? rest : [dow]
      }
      return [...prev, dow].sort((a, b) => a - b)
    })
  }

  const handleAddTime = () => {
    const normalized = normalizeClockTime(newTimeInput)
    if (!normalized) return
    setCalendarTimes((prev) => Array.from(new Set([...prev, normalized])).sort())
  }

  const handleRemoveTime = (time: string) => {
    setCalendarTimes((prev) => (prev.length > 1 ? prev.filter((x) => x !== time) : prev))
  }

  const handleSaveTriggers = () => {
    setSaving(true)
    setError(null)
    setSavedTick(false)
    setAutomationTrigger({
      targetId,
      onStartup,
      interval: {
        enabled: intervalEnabled,
        every: Math.max(1, intervalEvery),
        unit: intervalUnit,
      },
      calendar: {
        enabled: calendarEnabled,
        recurrence: calendarRecurrence,
        daysOfWeek: calendarRecurrence === "weekly" ? calendarDaysOfWeek : undefined,
        dayOfMonth: calendarRecurrence === "monthly" ? calendarDayOfMonth : undefined,
        times: calendarTimes,
        catchUpIfMissed: calendarCatchUp,
      },
      afterIngest: {
        enabled: afterIngestEnabled,
        minNewItems: Math.max(1, afterIngestMin),
      },
      onSourceAccepted,
      onPagesChanged: {
        enabled: onPagesChangedEnabled,
        minChangedPages: Math.max(1, onPagesChangedMin),
      },
      onReviewResolved,
      afterActivities: Array.from(afterSet),
    })
      .then((updated) => {
        onSaved(updated)
        setSavedTick(true)
        setTimeout(() => setSavedTick(false), 2000)
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
      <div>
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Clock className="h-4 w-4 text-muted-foreground" />
          {t("settings.sections.activity.triggersHeading")}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("settings.sections.activity.triggersHint")}
        </p>
        {runtimeState && runtimeState.lastRunAt > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.sections.activity.lastRunState", {
              time: new Date(runtimeState.lastRunAt).toLocaleString(),
            })}
          </p>
        )}
        {afterIngestEnabled &&
          afterIngestMin > 1 &&
          runtimeState &&
          runtimeState.pendingIngestedItems > 0 && (
            <p className="mt-0.5 text-xs font-medium text-primary">
              {t("settings.sections.activity.pendingIngestState", {
                current: runtimeState.pendingIngestedItems,
                target: afterIngestMin,
              })}
            </p>
          )}
      </div>

      {/* 1. Interval repetition */}
      <div className="space-y-2.5 rounded-md border bg-background/80 p-3">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={intervalEnabled}
            onChange={(e) => setIntervalEnabled(e.target.checked)}
            className="h-4 w-4"
          />
          {t("settings.sections.activity.intervalEnable")}
        </label>
        {intervalEnabled && (
          <div className="flex flex-wrap items-center gap-2 pl-6">
            <span className="text-xs text-muted-foreground">
              {t("settings.sections.activity.intervalEvery")}
            </span>
            <Input
              type="number"
              min={1}
              max={86400}
              value={intervalEvery}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10)
                setIntervalEvery(Number.isNaN(parsed) ? 1 : Math.max(1, parsed))
              }}
              className="h-8 w-24 text-xs"
            />
            <select
              value={intervalUnit}
              onChange={(e) => setIntervalUnit(e.target.value as IntervalUnit)}
              className="flex h-8 rounded-md border bg-background px-2.5 text-xs"
            >
              {INTERVAL_UNITS.map((unit) => (
                <option key={unit} value={unit}>
                  {t(`settings.sections.activity.intervalUnits.${unit}`)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* 2. Calendar schedule */}
      <div className="space-y-3 rounded-md border bg-background/80 p-3">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={calendarEnabled}
            onChange={(e) => setCalendarEnabled(e.target.checked)}
            className="h-4 w-4"
          />
          <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
          {t("settings.sections.activity.calendarEnable")}
        </label>
        {calendarEnabled && (
          <div className="space-y-3 pl-6">
            <div className="flex flex-wrap items-center gap-3">
              <Label className="text-xs">{t("settings.sections.activity.calendarRecurrence")}</Label>
              <select
                value={calendarRecurrence}
                onChange={(e) => setCalendarRecurrence(e.target.value as CalendarRecurrence)}
                className="flex h-8 rounded-md border bg-background px-2.5 text-xs"
              >
                {RECURRENCE_OPTIONS.map((rec) => (
                  <option key={rec} value={rec}>
                    {t(`settings.sections.activity.calendarRecurrences.${rec}`)}
                  </option>
                ))}
              </select>

              {calendarRecurrence === "monthly" && (
                <div className="flex items-center gap-2">
                  <Label className="text-xs">{t("settings.sections.activity.calendarDayOfMonth")}</Label>
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    value={calendarDayOfMonth}
                    onChange={(e) => {
                      const parsed = Number.parseInt(e.target.value, 10)
                      setCalendarDayOfMonth(Number.isNaN(parsed) ? 1 : Math.max(1, Math.min(31, parsed)))
                    }}
                    className="h-8 w-20 text-xs"
                  />
                </div>
              )}
            </div>

            {calendarRecurrence === "weekly" && (
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAY_INDICES.map((dow) => {
                  const active = calendarDaysOfWeek.includes(dow)
                  return (
                    <button
                      key={dow}
                      type="button"
                      onClick={() => toggleWeekday(dow)}
                      className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {t(`settings.sections.activity.calendarWeekdays.${dow}`)}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="space-y-1.5">
              <Label className="text-xs">{t("settings.sections.activity.calendarTimes")}</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                {calendarTimes.map((time) => (
                  <span
                    key={time}
                    className="inline-flex items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 font-mono text-xs"
                  >
                    {time}
                    {calendarTimes.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleRemoveTime(time)}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
                <div className="flex items-center gap-1">
                  <Input
                    type="time"
                    value={newTimeInput}
                    onChange={(e) => setNewTimeInput(e.target.value)}
                    className="h-7 w-28 text-xs"
                  />
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleAddTime}>
                    <Plus className="mr-1 h-3 w-3" />
                    {t("settings.sections.activity.calendarAddTime")}
                  </Button>
                </div>
              </div>
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={calendarCatchUp}
                onChange={(e) => setCalendarCatchUp(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              {t("settings.sections.activity.calendarCatchUp")}
            </label>
          </div>
        )}
      </div>

      {/* 3. Internal events */}
      <div className="space-y-2.5 rounded-md border bg-background/80 p-3">
        <p className="text-xs font-semibold text-muted-foreground">
          {t("settings.sections.activity.eventsHeading")}
        </p>

        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={onStartup}
            onChange={(e) => setOnStartup(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          {t("settings.sections.activity.eventOnStartup")}
        </label>

        <div className="space-y-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={afterIngestEnabled}
              onChange={(e) => setAfterIngestEnabled(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            {t("settings.sections.activity.eventAfterIngest")}
          </label>
          {afterIngestEnabled && (
            <div className="space-y-1 pl-6">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {t("settings.sections.activity.eventAfterIngestMin")}
                </span>
                <Input
                  type="number"
                  min={1}
                  max={10000}
                  value={afterIngestMin}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10)
                    setAfterIngestMin(Number.isNaN(parsed) ? 1 : Math.max(1, parsed))
                  }}
                  className="h-7 w-20 text-xs"
                />
              </div>
              <p className="text-[11px] text-muted-foreground">
                {t("settings.sections.activity.eventAfterIngestHint")}
              </p>
            </div>
          )}
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={onSourceAccepted}
            onChange={(e) => setOnSourceAccepted(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          {t("settings.sections.activity.eventOnSourceAccepted")}
        </label>

        <div className="space-y-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={onPagesChangedEnabled}
              onChange={(e) => setOnPagesChangedEnabled(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            {t("settings.sections.activity.eventOnPagesChanged")}
          </label>
          {onPagesChangedEnabled && (
            <div className="flex flex-wrap items-center gap-2 pl-6">
              <span className="text-xs text-muted-foreground">
                {t("settings.sections.activity.eventOnPagesChangedMin")}
              </span>
              <Input
                type="number"
                min={1}
                max={10000}
                value={onPagesChangedMin}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  setOnPagesChangedMin(Number.isNaN(parsed) ? 1 : Math.max(1, parsed))
                }}
                className="h-7 w-20 text-xs"
              />
            </div>
          )}
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={onReviewResolved}
            onChange={(e) => setOnReviewResolved(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          {t("settings.sections.activity.eventOnReviewResolved")}
        </label>
      </div>

      {/* 4. Chained after other activities */}
      <div className="space-y-2">
        <Label>{t("settings.sections.activity.afterActivitiesLabel")}</Label>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {candidates
            .filter((c) => c.id !== targetId)
            .map((candidate) => (
              <label
                key={candidate.id}
                className="flex cursor-pointer items-center gap-2 rounded border bg-background px-2.5 py-1.5 text-xs"
              >
                <input
                  type="checkbox"
                  checked={afterSet.has(candidate.id)}
                  onChange={(e) => toggleAfter(candidate.id, e.target.checked)}
                  className="h-3.5 w-3.5"
                />
                <span className="truncate">{candidate.label}</span>
              </label>
            ))}
        </div>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="flex items-center justify-end gap-3 border-t pt-3">
        {savedTick && <span className="text-xs text-emerald-600">{t("settings.savedTick")}</span>}
        <Button size="sm" disabled={saving} onClick={handleSaveTriggers}>
          {t("settings.save")}
        </Button>
      </div>
    </div>
  )
}

/** The lint settings of the project, including pages to ignore, with its own Save button and a link to the findings. */
function LintActivitySubsection({ projectPath }: { projectPath?: string }) {
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [lintConfig, setLintConfig] = useState<LintConfig>(DEFAULT_LINT_CONFIG)
  const [ignoredPagesDraft, setIgnoredPagesDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setLintConfig(DEFAULT_LINT_CONFIG)
    setIgnoredPagesDraft("")
    setError(null)
    if (!projectPath) return () => { active = false }
    loadLintConfig(projectPath)
      .then((cfg) => {
        if (!active) return
        setLintConfig(cfg)
        setIgnoredPagesDraft(cfg.ignorePages.join("\n"))
      })
      .catch((e: unknown) => {
        if (active) setError(String(e))
      })
    return () => { active = false }
  }, [projectPath])

  const handleSave = () => {
    if (!projectPath) return
    setSaving(true)
    setError(null)
    setSavedTick(false)
    saveLintConfig(projectPath, {
      ...lintConfig,
      ignorePages: ignoredPagesDraft.split("\n"),
    })
      .then((saved) => {
        setLintConfig(saved)
        setIgnoredPagesDraft(saved.ignorePages.join("\n"))
        setSavedTick(true)
        setTimeout(() => setSavedTick(false), 2000)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">{t("activityPage.activities.lint.name")}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("activityPage.activities.lint.description")}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setActiveView("lint")}>
          <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
          {t("settings.sections.activity.openLintFindings")}
        </Button>
      </div>

      <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
        <h4 className="text-sm font-semibold">{t("lint.ruleSettings")}</h4>
        <label className="flex cursor-pointer items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            disabled={!projectPath}
            checked={lintConfig.ignoreOrphan}
            onChange={(e) => setLintConfig((c) => ({ ...c, ignoreOrphan: e.target.checked }))}
            className="h-4 w-4"
          />
          {t("lint.ignoreOrphan")}
        </label>
        <label className="flex cursor-pointer items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            disabled={!projectPath}
            checked={lintConfig.ignoreNoOutlinks}
            onChange={(e) => setLintConfig((c) => ({ ...c, ignoreNoOutlinks: e.target.checked }))}
            className="h-4 w-4"
          />
          {t("lint.ignoreNoOutlinks")}
        </label>
        <div className="space-y-1.5">
          <Label>{t("lint.ignorePages")}</Label>
          <textarea
            rows={4}
            disabled={!projectPath}
            value={ignoredPagesDraft}
            onChange={(e) => setIgnoredPagesDraft(e.target.value)}
            placeholder={t("lint.ignorePagesPlaceholder")}
            className="w-full rounded-md border bg-background p-2 font-mono text-xs"
          />
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        <div className="flex items-center justify-end gap-3 border-t pt-3">
          {savedTick && <span className="text-xs text-emerald-600">{t("settings.savedTick")}</span>}
          <Button size="sm" disabled={!projectPath || saving} onClick={handleSave}>
            {t("settings.save")}
          </Button>
        </div>
      </div>

      {projectPath && (
        <CommentedJsonFileEditor
          title={t("settings.sections.plugins.lintConfigEditorTitle")}
          filePathLabel=".llm-wiki/lint-config.json"
          description={t("settings.sections.plugins.lintConfigEditorDesc")}
          hoverHelp={t("settings.sections.plugins.lintConfigEditorHover")}
          loadFile={async () => ({
            text: await readLintConfigFileText(projectPath),
            defaultText: stringifyCommentedJson(DEFAULT_LINT_CONFIG, {
              defaultHeader: LINT_CONFIG_FILE_HEADER,
            }),
          })}
          saveFile={async (nextText) => {
            const saved = await saveLintConfigFileText(projectPath, nextText)
            setLintConfig(saved.config)
            setIgnoredPagesDraft(saved.config.ignorePages.join("\n"))
            return { text: saved.text }
          }}
        />
      )}
    </div>
  )
}

/** The settings of the people name resolver, which matches different spellings of a person's name. It has its own Save button. */
function PeopleResolverConfigCard({ projectPath }: { projectPath?: string }) {
  const { t } = useTranslation()
  const [cfg, setCfg] = useState<PeopleResolverConfig>(DEFAULT_PEOPLE_RESOLVER_CONFIG)
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refreshConfig = useCallback(() => {
    if (!projectPath) return
    fetchPeopleResolverSnapshot(projectPath)
      .then((snap) => setCfg(snap.config))
      .catch(() => undefined)
  }, [projectPath])

  useEffect(() => {
    let active = true
    setCfg(DEFAULT_PEOPLE_RESOLVER_CONFIG)
    setError(null)
    if (!projectPath) return () => { active = false }
    fetchPeopleResolverSnapshot(projectPath)
      .then((snap) => {
        if (active) setCfg(snap.config)
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : String(e))
      })
    return () => { active = false }
  }, [projectPath])

  const handleSave = () => {
    if (!projectPath) return
    setSaving(true)
    setError(null)
    setSavedTick(false)
    updatePeopleResolverConfig(projectPath, cfg)
      .then((saved) => {
        setCfg(saved)
        setSavedTick(true)
        setTimeout(() => setSavedTick(false), 2000)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="space-y-4">
    <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
      <h4 className="text-sm font-semibold">
        {t("settings.sections.activity.peopleResolverHeading")}
      </h4>

      <div className="space-y-1.5">
        <Label>{t("settings.sections.activity.peopleAutoCreateLabel")}</Label>
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.activity.peopleAutoCreateHint")}
        </p>
        <select
          disabled={!projectPath}
          value={cfg.autoCreateMode}
          onChange={(e) =>
            setCfg((prev) => ({ ...prev, autoCreateMode: e.target.value as AutoCreatePeopleMode }))
          }
          className="flex h-9 w-full rounded-md border bg-background px-3 py-1 text-sm"
        >
          <option value="grounded">
            {t("settings.sections.activity.peopleAutoCreateModes.grounded")}
          </option>
          <option value="all-recurring">
            {t("settings.sections.activity.peopleAutoCreateModes.allRecurring")}
          </option>
          <option value="propose-only">
            {t("settings.sections.activity.peopleAutoCreateModes.proposeOnly")}
          </option>
        </select>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label>{t("settings.sections.activity.peopleMinMentionsLabel")}</Label>
          <Input
            type="number"
            min={1}
            max={20}
            disabled={!projectPath}
            value={cfg.minMentionsForNewPerson}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10)
              if (!Number.isNaN(parsed)) {
                setCfg((prev) => ({
                  ...prev,
                  minMentionsForNewPerson: Math.max(1, Math.min(20, parsed)),
                }))
              }
            }}
          />
        </div>

        <div className="space-y-1.5">
          <Label>{t("settings.sections.activity.peopleConfidenceLabel")}</Label>
          <Input
            type="number"
            min={50}
            max={99}
            disabled={!projectPath}
            value={cfg.aiConfidenceThreshold}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10)
              if (!Number.isNaN(parsed)) {
                setCfg((prev) => ({
                  ...prev,
                  aiConfidenceThreshold: Math.max(50, Math.min(99, parsed)),
                }))
              }
            }}
          />
        </div>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex items-center justify-end gap-3 border-t pt-3">
        {savedTick && <span className="text-xs text-emerald-600">{t("settings.savedTick")}</span>}
        <Button size="sm" disabled={!projectPath || saving} onClick={handleSave}>
          {t("settings.save")}
        </Button>
      </div>
    </div>

    {projectPath && (
      <div className="space-y-3">
        <CommentedJsonFileEditor
          title={t("settings.sections.plugins.peopleRulesEditorTitle")}
          filePathLabel=".llm-wiki/people-rules.json"
          description={t("settings.sections.plugins.peopleRulesEditorDesc")}
          hoverHelp={t("settings.sections.plugins.peopleRulesEditorHover")}
          loadFile={() => readPeopleManagedFile(projectPath, "people-rules")}
          saveFile={(nextText) => savePeopleManagedFile(projectPath, "people-rules", nextText)}
        />
        <CommentedJsonFileEditor
          title={t("settings.sections.plugins.peopleConfigEditorTitle")}
          filePathLabel=".llm-wiki/people-resolver-config.json"
          description={t("settings.sections.plugins.peopleConfigEditorDesc")}
          hoverHelp={t("settings.sections.plugins.peopleConfigEditorHover")}
          loadFile={() => readPeopleManagedFile(projectPath, "people-resolver-config")}
          saveFile={(nextText) =>
            savePeopleManagedFile(projectPath, "people-resolver-config", nextText)
          }
          onSaved={refreshConfig}
        />
      </div>
    )}
    </div>
  )
}

/** Draws the activity list on one side and the settings of the chosen activity or plugin on the other. */
export function ActivitySettingsSection({
  draft,
  setDraft,
  projectReady,
  subsection,
  onSubsectionChange,
  onOpenModelSettings,
}: {
  draft: SettingsDraft
  setDraft: DraftSetter
  projectReady: boolean
  subsection: ActivitySettingsSubsection
  onSubsectionChange: (next: ActivitySettingsSubsection) => void
  onOpenModelSettings?: () => void
}) {
  const { t, i18n } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [plugins, setPlugins] = useState<InstalledPluginSummary[]>([])
  const [triggers, setTriggers] = useState<Record<string, ActivityTriggerConfig>>({})
  const [runtimeStates, setRuntimeStates] = useState<Record<string, ActivityTriggerRuntimeState>>({})
  const [folderInput, setFolderInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [grouping, setGrouping] = useState<"origin" | "type">("origin")
  const [offPluginsOpen, setOffPluginsOpen] = useState(false)
  const locale = i18n.resolvedLanguage ?? i18n.language
  const { listed: listedPlugins, off: offPlugins } = splitPluginsForNavigation(plugins, project?.path, subsection, locale)

  const navigationGroups = groupActivityNavigation([
    ...ACTIVITY_IDS.map((id): ActivityNavigationItem => ({
      id,
      name: t(`activityPage.activities.${id}.name`),
      origin: "builtin",
      type: BUILTIN_ACTIVITY_TAGS[id][0],
    })),
    ...listedPlugins.map((plugin): ActivityNavigationItem => ({
      id: `plugin:${plugin.manifest.id}`,
      name: plugin.manifest.name,
      origin: "plugin",
      type: inferPluginTags(plugin.manifest)[0] ?? "maintenance",
      status: !plugin.enabled
        ? t("settings.sections.plugins.disabledBadge")
        : !isPluginEnabledForProject(plugin, project?.path)
          ? t("settings.sections.plugins.disabledProjectBadge")
          : undefined,
    })),
  ], grouping, locale)

  /** Switches a plugin on everywhere it is off (in the app and for this project), then shows its settings. */
  const turnOnPlugin = (plugin: InstalledPluginSummary) => {
    setError(null)
    const steps: Promise<unknown>[] = []
    if (!plugin.enabled) steps.push(setPluginEnabled(plugin.manifest.id, true))
    if (project?.path && !isPluginEnabledForProject({ ...plugin, enabled: true }, project.path)) {
      steps.push(setPluginEnabled(plugin.manifest.id, true, { scope: "project", projectPath: project.path }))
    }
    Promise.all(steps)
      .then(() => refresh())
      .then(() => {
        setOffPluginsOpen(false)
        onSubsectionChange(`plugin:${plugin.manifest.id}`)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const originLabel = (origin: string) => t(
    origin === "builtin"
      ? "settings.sections.activity.builtInBadge"
      : "settings.sections.activity.pluginBadge",
  )

  const refresh = useCallback(async () => {
    const [list, trig, states] = await Promise.all([
      listInstalledPlugins(),
      getAutomationTriggers().catch(() => ({})),
      project?.path ? getAutomationRuntimeStates(project.path).catch(() => ({})) : Promise.resolve({}),
    ])
    setPlugins(list)
    setTriggers(trig)
    setRuntimeStates(states)
  }, [project?.path])

  useEffect(() => {
    refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
    return subscribePluginChanges(() => {
      refresh().catch(() => undefined)
    })
  }, [refresh])

  const candidates: TriggerCandidate[] = [
    ...ACTIVITY_IDS.map((id) => ({
      id,
      label: t(`activityPage.activities.${id}.name`),
    })),
    ...plugins.map((p) => ({
      id: `plugin:${p.manifest.id}`,
      label: p.manifest.name,
    })),
  ]

  const installDir = (dir: string) => {
    const trimmed = dir.trim()
    if (!trimmed) return
    setBusy(true)
    setError(null)
    installPluginFromFolder(trimmed)
      .then(async (installed) => {
        setFolderInput("")
        await refresh()
        onSubsectionChange(`plugin:${installed.manifest.id}`)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  const handlePickAndInstall = () => {
    pickFolderDialog(t("settings.sections.plugins.installFromFolder"))
      .then((picked) => {
        if (picked) installDir(picked)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const handleReload = () => {
    setBusy(true)
    setError(null)
    reloadInstalledPlugins()
      .then((list) => setPlugins(list))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  const selectedPlugin = subsection.startsWith("plugin:")
    ? plugins.find((p) => `plugin:${p.manifest.id}` === subsection) ?? null
    : null

  const neverTriggered = findNeverTriggeredActivities(
    [
      {
        id: "source-folder",
        name: t("activityPage.activities.source-folder.name"),
        kind: "builtin",
        hasBuiltInAutoTrigger: Boolean(draft.sourceWatchConfig?.enabled),
        enabledGlobally: true,
        enabledForProject: true,
      },
      {
        id: "scheduled-import",
        name: t("activityPage.activities.scheduled-import.name"),
        kind: "builtin",
        hasBuiltInAutoTrigger: Boolean(
          draft.scheduledImportEnabled &&
            draft.scheduledImportPath.trim() &&
            draft.scheduledImportInterval > 0,
        ),
        enabledGlobally: true,
        enabledForProject: true,
      },
      {
        id: "lint",
        name: t("activityPage.activities.lint.name"),
        kind: "builtin",
        manualOnly: true,
        enabledGlobally: true,
        enabledForProject: true,
      },
      {
        id: "duplicate-scan",
        name: t("activityPage.activities.duplicate-scan.name"),
        kind: "builtin",
        manualOnly: true,
        enabledGlobally: true,
        enabledForProject: true,
      },
      {
        id: "list-builder",
        name: t("activityPage.activities.list-builder.name"),
        kind: "builtin",
        enabledGlobally: true,
        enabledForProject: true,
        trigger: triggers["list-builder"] ?? { afterIngest: { enabled: true, minNewItems: 1 } },
      },
      {
        id: "source-list-linker",
        name: t("activityPage.activities.source-list-linker.name"),
        kind: "builtin",
        enabledGlobally: true,
        enabledForProject: true,
        trigger: triggers["source-list-linker"] ?? { afterIngest: { enabled: true, minNewItems: 1 } },
      },
      {
        id: "people-name-resolver",
        name: t("activityPage.activities.people-name-resolver.name"),
        kind: "builtin",
        enabledGlobally: true,
        enabledForProject: true,
        trigger: triggers["people-name-resolver"],
      },
      {
        id: "hub-review",
        name: t("activityPage.activities.hub-review.name"),
        kind: "builtin",
        enabledGlobally: true,
        enabledForProject: true,
        trigger: triggers["hub-review"] ?? { interval: { enabled: true, every: 1, unit: "weeks" } },
      },
      ...plugins.map((p) => ({
        id: `plugin:${p.manifest.id}`,
        name: p.manifest.name,
        kind: "plugin" as const,
        enabledGlobally: p.enabled,
        enabledForProject: isPluginEnabledForProject(p, project?.path),
        trigger: triggers[`plugin:${p.manifest.id}`],
      })),
    ],
  )

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.activity.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.activity.description")}
        </p>
      </div>

      <div className="rounded-lg border border-border/60 bg-muted/15 p-3">
        {neverTriggered.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.activity.neverTriggeredNone")}
          </p>
        ) : (
          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">
              {t("settings.sections.activity.neverTriggeredHeading", { count: neverTriggered.length })}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {neverTriggered.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSubsectionChange(item.id as ActivitySettingsSubsection)}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs hover:bg-muted"
                >
                  <span className="font-medium">{item.name}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {t(`settings.sections.activity.neverTriggeredReasons.${item.reason}`)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="grid gap-6 md:grid-cols-[15rem_minmax(0,1fr)]">
        <nav className="space-y-4 rounded-lg border bg-muted/15 p-2.5 text-sm">
          <div className="border-b pb-3">
            <p className="mb-1 text-xs">{t("settings.sections.activity.groupBy")}</p>
            <div role="radiogroup" className="grid grid-cols-2 gap-1 rounded-md border bg-background p-0.5">
              {(["origin", "type"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={grouping === option}
                  title={t(option === "origin" ? "settings.sections.activity.groupByOriginHint" : "settings.sections.activity.groupByTypeHint")}
                  onClick={() => setGrouping(option)}
                  className={`rounded px-2 py-1 text-xs transition-colors ${
                    grouping === option ? "bg-primary/10 font-medium text-foreground" : "text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {t(option === "origin" ? "settings.sections.activity.origin" : "settings.sections.activity.activityType")}
                </button>
              ))}
            </div>
          </div>

          {navigationGroups.map((group) => (
            <div key={group.id}>
              <p className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {grouping === "type"
                  ? t(`activityPage.tags.${group.id}`)
                  : t(group.id === "builtin"
                    ? "settings.sections.activity.builtInGroup"
                    : "settings.sections.activity.pluginsGroup")}
              </p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const active = subsection === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSubsectionChange(item.id)}
                      aria-current={active ? "page" : undefined}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        active
                          ? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      <span className="min-w-0 break-words">
                        {item.name}
                        {item.status && <span className="block text-[10px] font-normal">{item.status}</span>}
                      </span>
                      <span className="max-w-[45%] shrink-0 break-words rounded bg-muted px-1.5 py-0.5 text-[10px]">
                        {grouping === "type" ? originLabel(item.origin) : t(`activityPage.tags.${item.type}`)}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}

          <div className="space-y-0.5 border-t pt-2">
            <button
              type="button"
              onClick={() => setOffPluginsOpen(true)}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <PlusCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {t("settings.sections.activity.offPluginsButton", { count: offPlugins.length })}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onSubsectionChange("all-prompts")}
              aria-current={subsection === "all-prompts" ? "page" : undefined}
              className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                subsection === "all-prompts"
                  ? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <FileText className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{t("settings.sections.activity.allPromptsTitle")}</span>
            </button>
            <button
              type="button"
              onClick={() => onSubsectionChange("manage-plugins")}
              className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                subsection === "manage-plugins"
                  ? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <FolderPlus className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{t("settings.sections.activity.managePlugins")}</span>
            </button>
          </div>
        </nav>

        <Dialog open={offPluginsOpen} onOpenChange={setOffPluginsOpen}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{t("settings.sections.activity.offPluginsTitle")}</DialogTitle>
              <DialogDescription>{t("settings.sections.activity.offPluginsDescription")}</DialogDescription>
            </DialogHeader>
            {offPlugins.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("settings.sections.activity.offPluginsNone")}</p>
            ) : (
              <ul className="max-h-[60vh] space-y-2 overflow-y-auto">
                {offPlugins.map((plugin) => (
                  <li key={plugin.manifest.id} className="flex items-start justify-between gap-3 rounded-md border p-2.5">
                    <div className="min-w-0">
                      <p className="font-medium">
                        {plugin.manifest.name}
                        <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                          {t(`activityPage.tags.${inferPluginTags(plugin.manifest)[0] ?? "maintenance"}`)}
                        </span>
                      </p>
                      {plugin.manifest.description && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{plugin.manifest.description}</p>
                      )}
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {t(plugin.enabled
                          ? "settings.sections.activity.offPluginsOffHere"
                          : "settings.sections.activity.offPluginsOffEverywhere")}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col gap-1">
                      <Button size="sm" onClick={() => turnOnPlugin(plugin)}>
                        {t("settings.sections.activity.offPluginsTurnOn")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setOffPluginsOpen(false)
                          onSubsectionChange(`plugin:${plugin.manifest.id}`)
                        }}
                      >
                        {t("settings.sections.activity.offPluginsView")}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </DialogContent>
        </Dialog>

        <div className="min-w-0 space-y-5">
          {subsection === "source-folder" && (
            <SourceWatchSection draft={draft} setDraft={setDraft} projectReady={projectReady} />
          )}

          {subsection === "ingest" && (
            <div className="space-y-4">
              <SourceProcessingSection draft={draft} setDraft={setDraft} projectReady={projectReady} />
              <IngestAiSection onOpenModelSettings={onOpenModelSettings} />
              {project?.path && (
                <div className="space-y-3">
                  <CommentedJsonFileEditor
                    title={t("settings.sections.plugins.excludeFileEditorTitle")}
                    filePathLabel=".llm-wiki/exclude.txt"
                    description={t("settings.sections.plugins.excludeFileEditorDesc")}
                    hoverHelp={t("settings.sections.plugins.excludeFileEditorHover")}
                    rawTextMode
                    loadFile={async () => ({
                      text: await readSourceExclusionsText(project.path),
                      defaultText: `${EXCLUDE_FILE_HEADER}\n`,
                    })}
                    saveFile={async (nextText) => {
                      const saved = await saveSourceExclusionsText(project.path, nextText)
                      return { text: saved.text }
                    }}
                  />
                  <CommentedJsonFileEditor
                    title={t("settings.sections.plugins.dataPolicyEditorTitle")}
                    filePathLabel=".llm-wiki/data-policy.json"
                    description={t("settings.sections.plugins.dataPolicyEditorDesc")}
                    hoverHelp={t("settings.sections.plugins.dataPolicyEditorHover")}
                    loadFile={async () => {
                      const policyPath = `${normalizePath(project.path)}/.llm-wiki/data-policy.json`
                      const defaultHeader = [
                        "Restricted Data Model Policy (.llm-wiki/data-policy.json)",
                        "By default, sources marked data_class: restricted can only be sent to local Ollama.",
                        "Add approved provider names (such as \"azure\" or \"custom\") to allowedRestrictedProviders.",
                      ]
                      const defaultText = stringifyCommentedJson(
                        { allowedRestrictedProviders: [] },
                        { defaultHeader },
                      )
                      const raw = await readFile(policyPath).catch(() => null)
                      if (raw === null) return { text: defaultText, defaultText }
                      try {
                        return {
                          text: ensureCommentHeaderOnRawJson(raw, defaultHeader).formattedText,
                          defaultText,
                        }
                      } catch {
                        return { text: raw, defaultText }
                      }
                    }}
                    saveFile={async (nextText) => {
                      const pp = normalizePath(project.path)
                      const defaultHeader = [
                        "Restricted Data Model Policy (.llm-wiki/data-policy.json)",
                        "By default, sources marked data_class: restricted can only be sent to local Ollama.",
                        "Add approved provider names (such as \"azure\" or \"custom\") to allowedRestrictedProviders.",
                      ]
                      const { formattedText } = ensureCommentHeaderOnRawJson(nextText, defaultHeader)
                      await createDirectory(`${pp}/.llm-wiki`)
                      await writeFileAtomic(`${pp}/.llm-wiki/data-policy.json`, formattedText)
                      return { text: formattedText }
                    }}
                  />
                  <CommentedJsonFileEditor
                    title={t("settings.sections.plugins.triagePartsEditorTitle")}
                    filePathLabel=".llm-wiki/triage-prompt-parts.json"
                    description={t("settings.sections.plugins.triagePartsEditorDesc")}
                    hoverHelp={t("settings.sections.plugins.triagePartsEditorHover")}
                    loadFile={() => readTriagePromptPartsText(project.path)}
                    saveFile={(nextText) => saveTriagePromptPartsText(project.path, nextText)}
                  />
                  <CommentedJsonFileEditor
                    title={t("settings.sections.plugins.attachmentRulesEditorTitle")}
                    filePathLabel=".llm-wiki/attachment-rules.json"
                    description={t("settings.sections.plugins.attachmentRulesEditorDesc")}
                    hoverHelp={t("settings.sections.plugins.attachmentRulesEditorHover")}
                    loadFile={() => readAttachmentRulesText(project.path)}
                    saveFile={(nextText) => saveAttachmentRulesText(project.path, nextText)}
                  />
                </div>
              )}
            </div>
          )}

          {subsection === "scheduled-import" && (
            <ScheduledImportSection draft={draft} setDraft={setDraft} />
          )}

          {subsection === "lint" && (
            <LintActivitySubsection projectPath={project?.path} />
          )}

          {subsection === "duplicate-scan" && (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-lg font-semibold">
                    {t("activityPage.activities.duplicate-scan.name")}
                  </h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t("activityPage.activities.duplicate-scan.description")}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => setActiveView("duplicates")}>
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                  {t("settings.sections.activity.openDuplicateFindings")}
                </Button>
              </div>
              <div className="rounded-lg border border-border/60 bg-muted/20 p-4 text-sm text-muted-foreground">
                {t("settings.sections.activity.duplicateScanInfo")}
              </div>
              {project?.path && (
                <CommentedJsonFileEditor
                  title={t("settings.sections.plugins.dedupFileEditorTitle")}
                  filePathLabel=".llm-wiki/dedup-not-duplicates.json"
                  description={t("settings.sections.plugins.dedupFileEditorDesc")}
                  hoverHelp={t("settings.sections.plugins.dedupFileEditorHover")}
                  loadFile={async () => ({
                    text: await readNotDuplicatesFileText(project.path),
                    defaultText: stringifyCommentedJson([], {
                      defaultHeader: DEDUP_WHITELIST_FILE_HEADER,
                    }),
                  })}
                  saveFile={async (nextText) => {
                    const saved = await saveNotDuplicatesFileText(project.path, nextText)
                    return { text: saved.text }
                  }}
                />
              )}
            </div>
          )}

          {(subsection === "list-builder" ||
            subsection === "source-list-linker" ||
            subsection === "people-name-resolver") && (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-lg font-semibold">
                    {t(`activityPage.activities.${subsection}.name`)}
                  </h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t(`activityPage.activities.${subsection}.description`)}
                  </p>
                </div>
                {subsection === "people-name-resolver" && (
                  <Button size="sm" variant="outline" onClick={() => setActiveView("people-review")}>
                    <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                    {t("settings.sections.activity.openPeopleFindings")}
                  </Button>
                )}
              </div>
              {subsection === "people-name-resolver" && (
                <PeopleResolverConfigCard projectPath={project?.path} />
              )}
              <AutomationTriggersCard
                targetId={subsection}
                candidates={candidates}
                initialTrigger={triggers[subsection]}
                runtimeState={runtimeStates[subsection]}
                builtInAfterIngest={
                  subsection === "list-builder" || subsection === "source-list-linker"
                }
                onSaved={setTriggers}
              />
            </div>
          )}

          {selectedPlugin && (
            <div className="space-y-4">
              <PluginDetailPanel
                plugin={selectedPlugin}
                projectPath={project?.path}
                onToggleEnabled={(enabled) => {
                  setPluginEnabled(selectedPlugin.manifest.id, enabled)
                    .then(() => refresh())
                    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                }}
                onToggleProjectEnabled={
                  project?.path
                    ? (enabled) => {
                        setPluginEnabled(selectedPlugin.manifest.id, enabled, {
                          scope: "project",
                          projectPath: project.path,
                        })
                          .then(() => refresh())
                          .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                      }
                    : undefined
                }
                onUninstall={() => {
                  uninstallPlugin(selectedPlugin.manifest.id)
                    .then(async () => {
                      await refresh()
                      onSubsectionChange("manage-plugins")
                    })
                    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                }}
              />
              <AutomationTriggersCard
                targetId={`plugin:${selectedPlugin.manifest.id}`}
                candidates={candidates}
                initialTrigger={triggers[`plugin:${selectedPlugin.manifest.id}`]}
                runtimeState={runtimeStates[`plugin:${selectedPlugin.manifest.id}`]}
                onSaved={setTriggers}
              />
            </div>
          )}

          {subsection === "all-prompts" && <AllPromptsSection projectPath={project?.path} />}

          {subsection === "manage-plugins" && (
            <div className="space-y-5">
              <div>
                <h3 className="text-lg font-semibold">{t("settings.sections.plugins.title")}</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t("settings.sections.plugins.description")}
                </p>
              </div>
              <BackgroundWorkerCard />
              <div className="space-y-3 rounded-lg border p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    placeholder={t("settings.sections.plugins.folderPathPlaceholder")}
                    className="min-w-[14rem] flex-1"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !folderInput.trim()}
                    onClick={() => installDir(folderInput)}
                  >
                    {t("settings.sections.plugins.installPath")}
                  </Button>
                  <Button size="sm" disabled={busy} onClick={handlePickAndInstall}>
                    <FolderPlus className="mr-1.5 h-4 w-4" />
                    {t("settings.sections.plugins.installFromFolder")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={handleReload}>
                    <RefreshCw className="mr-1.5 h-4 w-4" />
                    {t("settings.sections.plugins.reload")}
                  </Button>
                </div>
                {error && <p className="text-xs text-destructive">{error}</p>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
