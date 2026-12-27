import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Clock, ExternalLink, FolderPlus, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { pickFolderDialog } from "@/commands/dialog"
import { ACTIVITY_IDS, BUILTIN_ACTIVITY_TAGS, type ActivityId } from "@/lib/activities"
import { queueMode } from "@/lib/ingest-queue-client"
import {
  DEFAULT_LINT_CONFIG,
  loadLintConfig,
  saveLintConfig,
  type LintConfig,
} from "@/lib/lint-config"
import {
  getAutomationTriggers,
  installPluginFromFolder,
  listInstalledPlugins,
  reloadInstalledPlugins,
  setAutomationTrigger,
  setPluginEnabled,
  subscribePluginChanges,
  uninstallPlugin,
} from "@/lib/plugin-client"
import { inferPluginTags, type InstalledPluginSummary } from "@/lib/plugins/manifest"
import { useWikiStore } from "@/stores/wiki-store"
import type { ActivityTriggerConfig } from "@/worker/plugin-registry"
import type { DraftSetter, SettingsDraft } from "../settings-types"
import { BackgroundWorkerCard } from "./background-worker-card"
import { PluginDetailPanel } from "./plugins-section"
import { ScheduledImportSection } from "./scheduled-import-section"
import { SourceWatchSection } from "./source-watch-section"

export type ActivitySettingsSubsection = ActivityId | `plugin:${string}` | "manage-plugins"

export function usesGlobalSettingsSaveBar(subsection: string): boolean {
  return subsection === "ingest" || subsection === "scheduled-import"
}

export function resolveInitialActivitySubsection(
  requestedSection: string | null,
  requestedTarget: string | null,
): ActivitySettingsSubsection {
  if (requestedSection === "source-watch") return "ingest"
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
    if (requestedTarget.startsWith("plugin:")) return requestedTarget as `plugin:${string}`
    return `plugin:${requestedTarget}`
  }
  return "ingest"
}

interface TriggerCandidate {
  id: string
  label: string
}

function AutomationTriggersCard({
  targetId,
  candidates,
  initialTrigger,
  builtInAfterIngest = false,
  onSaved,
}: {
  targetId: string
  candidates: readonly TriggerCandidate[]
  initialTrigger?: ActivityTriggerConfig
  builtInAfterIngest?: boolean
  onSaved: (next: Record<string, ActivityTriggerConfig>) => void
}) {
  const { t } = useTranslation()
  const [everyMinutes, setEveryMinutes] = useState<number>(initialTrigger?.everyMinutes ?? 0)
  const [afterSet, setAfterSet] = useState<Set<string>>(
    () => new Set(initialTrigger?.afterActivities ?? []),
  )
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const afterKey = (initialTrigger?.afterActivities ?? []).join("\0")
  const minsVal = initialTrigger?.everyMinutes ?? 0

  useEffect(() => {
    setEveryMinutes(minsVal)
    setAfterSet(new Set(afterKey ? afterKey.split("\0") : []))
    setError(null)
  }, [targetId, minsVal, afterKey])

  const toggleAfter = (candidateId: string, checked: boolean) => {
    setAfterSet((prev) => {
      const next = new Set(prev)
      if (checked) next.add(candidateId)
      else next.delete(candidateId)
      return next
    })
  }

  const handleSaveTriggers = () => {
    setSaving(true)
    setError(null)
    setSavedTick(false)
    setAutomationTrigger({
      targetId,
      everyMinutes: everyMinutes > 0 ? everyMinutes : 0,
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
        {builtInAfterIngest && (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.sections.activity.builtInAfterIngestNote")}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <Label>{t("settings.sections.activity.timerMinutes")}</Label>
        <Input
          type="number"
          min={0}
          max={10080}
          value={everyMinutes}
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10)
            setEveryMinutes(Number.isNaN(parsed) ? 0 : Math.max(0, parsed))
          }}
          className="w-32"
        />
      </div>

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
    </div>
  )
}

export function ActivitySettingsSection({
  draft,
  setDraft,
  projectReady,
  subsection,
  onSubsectionChange,
}: {
  draft: SettingsDraft
  setDraft: DraftSetter
  projectReady: boolean
  subsection: ActivitySettingsSubsection
  onSubsectionChange: (next: ActivitySettingsSubsection) => void
}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [plugins, setPlugins] = useState<InstalledPluginSummary[]>([])
  const [triggers, setTriggers] = useState<Record<string, ActivityTriggerConfig>>({})
  const [folderInput, setFolderInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workerActive = queueMode() === "worker"

  const refresh = useCallback(async () => {
    if (!workerActive) {
      setPlugins([])
      setTriggers({})
      return
    }
    const [list, trig] = await Promise.all([
      listInstalledPlugins(),
      getAutomationTriggers().catch(() => ({})),
    ])
    setPlugins(list)
    setTriggers(trig)
  }, [workerActive])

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

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.activity.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.activity.description")}
        </p>
      </div>

      <div className="grid gap-6 md:grid-cols-[15rem_minmax(0,1fr)]">
        <nav className="space-y-4 rounded-lg border bg-muted/15 p-2.5 text-sm">
          <div>
            <p className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("settings.sections.activity.builtInGroup")}
            </p>
            <div className="space-y-0.5">
              {ACTIVITY_IDS.map((id) => {
                const active = subsection === id
                const firstTag = BUILTIN_ACTIVITY_TAGS[id]?.[0]
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onSubsectionChange(id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                      active
                        ? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span className="truncate">{t(`activityPage.activities.${id}.name`)}</span>
                    {firstTag && (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                        {t(`activityPage.tags.${firstTag}`)}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {plugins.length > 0 && (
            <div>
              <p className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("settings.sections.activity.pluginsGroup")}
              </p>
              <div className="space-y-0.5">
                {plugins.map((p) => {
                  const key: ActivitySettingsSubsection = `plugin:${p.manifest.id}`
                  const active = subsection === key
                  const firstTag = inferPluginTags(p.manifest)[0]
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => onSubsectionChange(key)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        active
                          ? "bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      <span className="truncate">
                        {p.manifest.name}
                        {!p.enabled ? ` (${t("settings.sections.plugins.disabledBadge")})` : ""}
                      </span>
                      {firstTag && (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                          {t(`activityPage.tags.${firstTag}`)}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="border-t pt-2">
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

        <div className="min-w-0 space-y-5">
          {subsection === "ingest" && (
            <SourceWatchSection draft={draft} setDraft={setDraft} projectReady={projectReady} />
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
            </div>
          )}

          {(subsection === "list-builder" ||
            subsection === "source-list-linker" ||
            subsection === "people-name-resolver") && (
            <div className="space-y-4">
              <div>
                <h3 className="text-lg font-semibold">
                  {t(`activityPage.activities.${subsection}.name`)}
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t(`activityPage.activities.${subsection}.description`)}
                </p>
              </div>
              {workerActive ? (
                <AutomationTriggersCard
                  targetId={subsection}
                  candidates={candidates}
                  initialTrigger={triggers[subsection]}
                  builtInAfterIngest={
                    subsection === "list-builder" || subsection === "source-list-linker"
                  }
                  onSaved={setTriggers}
                />
              ) : (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                  {t("settings.sections.plugins.workerRequired")}
                </div>
              )}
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
                onUninstall={() => {
                  uninstallPlugin(selectedPlugin.manifest.id)
                    .then(async () => {
                      await refresh()
                      onSubsectionChange("manage-plugins")
                    })
                    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                }}
              />
              {workerActive && (
                <AutomationTriggersCard
                  targetId={`plugin:${selectedPlugin.manifest.id}`}
                  candidates={candidates}
                  initialTrigger={triggers[`plugin:${selectedPlugin.manifest.id}`]}
                  onSaved={setTriggers}
                />
              )}
            </div>
          )}

          {subsection === "manage-plugins" && (
            <div className="space-y-5">
              <div>
                <h3 className="text-lg font-semibold">{t("settings.sections.plugins.title")}</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t("settings.sections.plugins.description")}
                </p>
              </div>
              <BackgroundWorkerCard />
              {workerActive && (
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
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
