/**
 * The Maintenance section of the settings, with housekeeping tools for the open project.
 * The user can export, import or rebuild the project's data, manage the saved file history (turn it on, set how long it is kept, clear it), and check the background worker. The duplicate page check now lives on the Review page, and this section links there.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { useAppDialog } from "@/stores/app-dialog-store"
import { invoke } from "@tauri-apps/api/core"
import { open, save } from "@tauri-apps/plugin-dialog"
import {
  Wrench,
  Loader2,
  Trash2,
  Clock,
  Archive,
  ListRestart,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useWikiStore } from "@/stores/wiki-store"
import { refreshProjectFileTree } from "@/lib/project-file-tree-refresh"
import {
  clearFileHistory,
  getFileHistorySettings,
  getFileHistoryStats,
  setFileHistorySettings,
  type FileHistorySettings,
  type FileHistoryStats,
} from "@/commands/fs"
import { openProject } from "@/lib/project-open"
import { addToRecentProjects } from "@/lib/project-store"
import { BackgroundWorkerCard } from "./background-worker-card"

/** Draws the maintenance tools and shows how much space the file history uses. */
export function MaintenanceSection() {
  const { t } = useTranslation()
  const appDialog = useAppDialog()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [projectToolStatus, setProjectToolStatus] = useState<string | null>(null)
  const [projectToolBusy, setProjectToolBusy] = useState(false)
  const [historyStats, setHistoryStats] = useState<FileHistoryStats | null>(null)
  const [historySettings, setHistorySettingsState] = useState<FileHistorySettings | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const refreshHistoryStats = useCallback(async () => {
    if (!project) {
      setHistoryStats(null)
      return
    }
    const projectPath = project.path
    try {
      setHistoryError(null)
      const stats = await getFileHistoryStats(projectPath)
      if (useWikiStore.getState().project?.path === projectPath) {
        setHistoryStats(stats)
      }
    } catch (error) {
      if (useWikiStore.getState().project?.path !== projectPath) return
      console.warn("[Maintenance] failed to load file history stats:", error)
      setHistoryError(String(error))
      setHistoryStats(null)
    }
  }, [project])

  useEffect(() => {
    void refreshHistoryStats()
  }, [refreshHistoryStats])

  useEffect(() => {
    let active = true
    setHistorySettingsState(null)
    setHistoryBusy(false)
    setHistoryError(null)
    if (!project) return () => { active = false }
    void getFileHistorySettings(project.path)
      .then((settings) => {
        if (active) setHistorySettingsState(settings)
      })
      .catch((error) => {
        if (active) setHistoryError(String(error))
      })
    return () => { active = false }
  }, [project])

  const updateHistorySettings = useCallback(async (next: FileHistorySettings) => {
    if (!project) return
    const projectPath = project.path
    setHistoryBusy(true)
    try {
      setHistoryError(null)
      const saved = await setFileHistorySettings(projectPath, next)
      if (useWikiStore.getState().project?.path !== projectPath) return
      setHistorySettingsState(saved)
      setHistoryStats(await getFileHistoryStats(projectPath))
    } catch (error) {
      if (useWikiStore.getState().project?.path !== projectPath) return
      setHistoryError(String(error))
      try {
        setHistorySettingsState(await getFileHistorySettings(projectPath))
      } catch {
        // Keep the original settings error visible.
      }
    } finally {
      if (useWikiStore.getState().project?.path === projectPath) {
        setHistoryBusy(false)
      }
    }
  }, [project])

  const commitHistoryRetention = useCallback(async (value: number) => {
    if (!historySettings) return
    if (value === 0 && !(await appDialog.confirm({
      message: t("settings.sections.maintenance.history.zeroConfirm"),
      variant: "destructive",
    }))) {
      if (project) {
        const projectPath = project.path
        try {
          const settings = await getFileHistorySettings(projectPath)
          if (useWikiStore.getState().project?.path === projectPath) {
            setHistorySettingsState(settings)
          }
        } catch (error) {
          if (useWikiStore.getState().project?.path === projectPath) {
            setHistoryError(String(error))
          }
        }
      }
      return
    }
    await updateHistorySettings({
      ...historySettings,
      enabled: value === 0 ? false : historySettings.enabled,
      maxVersionsPerFile: value,
    })
  }, [appDialog, historySettings, project, t, updateHistorySettings])

  const handleClearHistory = useCallback(async () => {
    if (!project || !(await appDialog.confirm({
      message: t("settings.sections.maintenance.history.confirm"),
      variant: "destructive",
    }))) return
    const projectPath = project.path
    setHistoryBusy(true)
    try {
      setHistoryError(null)
      await clearFileHistory(projectPath)
      if (useWikiStore.getState().project?.path !== projectPath) return
      setHistoryStats(await getFileHistoryStats(projectPath))
    } catch (error) {
      if (useWikiStore.getState().project?.path === projectPath) {
        setHistoryError(String(error))
      }
    } finally {
      if (useWikiStore.getState().project?.path === projectPath) {
        setHistoryBusy(false)
      }
    }
  }, [appDialog, project, t])

  const handleRebuildIndex = useCallback(async () => {
    if (!project) return
    setProjectToolBusy(true)
    try {
      const result = await invoke<{ pages: number; groups: number }>("rebuild_wiki_index", { projectPath: project.path })
      await refreshProjectFileTree(project.path, { bumpDataVersion: true })
      setProjectToolStatus(t("settings.sections.maintenance.projectData.rebuilt", { pages: result.pages, groups: result.groups }))
    } catch (error) { setProjectToolStatus(String(error)) } finally { setProjectToolBusy(false) }
  }, [project, t])

  const handleExportProject = useCallback(async () => {
    if (!project) return
    const destination = await save({ defaultPath: `${project.name}.llmwiki.zip`, filters: [{ name: "LLM Wiki project", extensions: ["zip"] }] })
    if (!destination) return
    setProjectToolBusy(true)
    try {
      await invoke("export_project_archive", { projectPath: project.path, destination })
      setProjectToolStatus(t("settings.sections.maintenance.projectData.exported", { path: destination }))
    } catch (error) { setProjectToolStatus(String(error)) } finally { setProjectToolBusy(false) }
  }, [project, t])

  const handleImportProject = useCallback(async () => {
    const archive = await open({ multiple: false, filters: [{ name: "LLM Wiki project", extensions: ["zip"] }] })
    if (!archive || Array.isArray(archive)) return
    const destination = await open({ directory: true, multiple: false, createDirectories: true })
    if (!destination || Array.isArray(destination)) return
    setProjectToolBusy(true)
    try {
      const path = await invoke<string>("import_project_archive", { archivePath: archive, destination })
      const imported = await openProject(path)
      await addToRecentProjects(imported)
      setProjectToolStatus(t("settings.sections.maintenance.projectData.imported", { name: imported.name }))
    } catch (error) { setProjectToolStatus(String(error)) } finally { setProjectToolBusy(false) }
  }, [t])

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">
          {t("settings.sections.maintenance.title", { defaultValue: "Maintenance" })}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.maintenance.description", {
            defaultValue:
              "Tools for cleaning up the wiki — detect and merge duplicate entities/concepts that the LLM created under different names across re-ingests.",
          })}
        </p>
      </div>

      <BackgroundWorkerCard />

      <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div className="flex items-center gap-2"><ListRestart className="h-4 w-4 text-muted-foreground" /><h3 className="text-sm font-semibold">{t("settings.sections.maintenance.projectData.title")}</h3></div>
        <p className="text-xs text-muted-foreground">{t("settings.sections.maintenance.projectData.description")}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void handleRebuildIndex()} disabled={!project || projectToolBusy}>{t("settings.sections.maintenance.projectData.rebuild")}</Button>
          <Button variant="outline" onClick={() => void handleExportProject()} disabled={!project || projectToolBusy}><Archive className="h-4 w-4" />{t("settings.sections.maintenance.projectData.export")}</Button>
          <Button variant="outline" onClick={() => void handleImportProject()} disabled={projectToolBusy}>{t("settings.sections.maintenance.projectData.import")}</Button>
        </div>
        {projectToolStatus && <p className="text-xs text-muted-foreground">{projectToolStatus}</p>}
      </div>

      <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            {t("settings.sections.maintenance.history.title")}
          </h3>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.maintenance.history.description")}
        </p>
        {historySettings && (
          <div className="space-y-3 rounded-md border border-border/60 bg-background/60 p-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="file-history-enabled">
                  {t("settings.sections.maintenance.history.enabled")}
                </Label>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("settings.sections.maintenance.history.enabledHint")}
                </p>
              </div>
              <button
                id="file-history-enabled"
                type="button"
                role="switch"
                aria-checked={historySettings.enabled}
                disabled={!project || historyBusy}
                onClick={() => void updateHistorySettings({
                  ...historySettings,
                  enabled: !historySettings.enabled,
                })}
                className={`relative h-6 w-11 shrink-0 rounded-full border transition-colors disabled:opacity-50 ${historySettings.enabled ? "border-primary bg-primary" : "border-border bg-muted"}`}
              >
                <span className={`absolute top-0.5 h-[18px] w-[18px] rounded-full bg-background shadow-sm transition-transform ${historySettings.enabled ? "left-[22px]" : "left-0.5"}`} />
              </button>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="file-history-retention">
                  {t("settings.sections.maintenance.history.retention")}
                </Label>
                <span className="text-xs font-medium tabular-nums">
                  {t("settings.sections.maintenance.history.retentionValue", {
                    count: historySettings.maxVersionsPerFile,
                  })}
                </span>
              </div>
              <input
                id="file-history-retention"
                type="range"
                min={0}
                max={30}
                step={1}
                value={historySettings.maxVersionsPerFile}
                disabled={!project || historyBusy}
                onChange={(event) => setHistorySettingsState({
                  ...historySettings,
                  maxVersionsPerFile: Number(event.target.value),
                })}
                onPointerUp={(event) => void commitHistoryRetention(Number(event.currentTarget.value))}
                onKeyUp={(event) => {
                  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
                    void commitHistoryRetention(Number(event.currentTarget.value))
                  }
                }}
                className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-primary disabled:cursor-not-allowed disabled:opacity-50"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.maintenance.history.retentionHint")}
              </p>
            </div>
          </div>
        )}
        {historyStats && (
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.maintenance.history.usage", {
              size: formatBytes(historyStats.bytes),
              files: historyStats.files,
              entries: historyStats.entries,
            })}
          </p>
        )}
        {historyError && <p className="text-xs text-destructive">{historyError}</p>}
        <Button
          variant="outline"
          onClick={() => void handleClearHistory()}
          disabled={!project || historyBusy || !historyStats || historyStats.files === 0}
        >
          {historyBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
          {t("settings.sections.maintenance.history.clear")}
        </Button>
      </div>

      <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div className="flex items-center gap-2">
          <Wrench className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            {t("settings.sections.maintenance.dedup.title", {
              defaultValue: "Detect duplicate entities / concepts",
            })}
          </h3>
        </div>
        <p className="text-xs text-muted-foreground">{t("settings.sections.maintenance.dedup.movedToReview")}</p>
        <Button variant="outline" onClick={() => setActiveView("duplicates")}>
          {t("settings.sections.maintenance.dedup.openReview")}
        </Button>
      </div>
    </div>
  )
}

/** Formats a size in bytes as B, KB or MB with one decimal. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
