/**
 * One dialog for managing plugins, opened from the activity list. The Installed tab lists every plugin with its
 * type, where it came from (with the app or added by the user) and switches to turn it on or off for the app and for
 * the open project; plugins the user added can also be removed. The Add tab installs a plugin from a folder and
 * reloads the plugin folders after a plugin was changed on disk.
 */
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { FolderPlus, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { pickFolderDialog } from "@/commands/dialog"
import {
  installPluginFromFolder,
  reloadInstalledPlugins,
  setPluginEnabled,
  uninstallPlugin,
} from "@/lib/plugin-client"
import { inferPluginTags, isPluginEnabledForProject, type InstalledPluginSummary } from "@/lib/plugins/manifest"
import { useAppDialog } from "@/stores/app-dialog-store"

export type PluginFilter = "all" | "on" | "off"

/** The plugins that match the filter, sorted by name; "on" means switched on for this project. */
export function filterPlugins(
  plugins: readonly InstalledPluginSummary[],
  filter: PluginFilter,
  projectPath: string | undefined,
  locale: string,
): InstalledPluginSummary[] {
  const compareNames = new Intl.Collator(locale, { numeric: true, sensitivity: "base" }).compare
  return plugins
    .filter((plugin) => filter === "all" || isPluginEnabledForProject(plugin, projectPath) === (filter === "on"))
    .sort((left, right) => compareNames(left.manifest.name, right.manifest.name))
}

/** The manage-plugins dialog; the caller refreshes its own list through `onChanged`. */
export function PluginManagerDialog({
  open,
  onOpenChange,
  plugins,
  projectPath,
  onChanged,
  onViewSettings,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  plugins: readonly InstalledPluginSummary[]
  projectPath?: string
  onChanged: () => Promise<void>
  onViewSettings: (pluginId: string) => void
}) {
  const { t, i18n } = useTranslation()
  const appDialog = useAppDialog()
  const [tab, setTab] = useState<"installed" | "add">("installed")
  const [filter, setFilter] = useState<PluginFilter>("all")
  const [folder, setFolder] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const shown = filterPlugins(plugins, filter, projectPath, i18n.resolvedLanguage ?? i18n.language)

  /** Runs one change, then refreshes the list; an error is shown in the dialog. */
  const act = (work: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    work()
      .then(() => onChanged())
      .then(() => {
        if (done) setNotice(done)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  const install = (dir: string) => {
    const trimmed = dir.trim()
    if (!trimmed) return
    act(async () => {
      const installed = await installPluginFromFolder(trimmed)
      setFolder("")
      setTab("installed")
      setNotice(t("settings.sections.plugins.pm_installed", { name: installed.manifest.name }))
    })
  }

  const remove = (plugin: InstalledPluginSummary) => {
    appDialog
      .confirm({
        message: t("settings.sections.plugins.pm_removeConfirm", { name: plugin.manifest.name }),
        confirmLabel: t("settings.sections.plugins.pm_remove"),
      })
      .then((yes) => {
        if (yes) act(() => uninstallPlugin(plugin.manifest.id))
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const tabClass = (active: boolean) =>
    `rounded px-3 py-1 text-xs transition-colors ${active ? "bg-primary/10 font-medium text-foreground" : "text-muted-foreground hover:bg-muted"}`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("settings.sections.plugins.pm_title")}</DialogTitle>
          <DialogDescription>{t("settings.sections.plugins.pm_description")}</DialogDescription>
        </DialogHeader>

        <div role="tablist" className="flex gap-1 border-b pb-2">
          <button type="button" role="tab" aria-selected={tab === "installed"} className={tabClass(tab === "installed")} onClick={() => setTab("installed")}>
            {t("settings.sections.plugins.pm_tabInstalled", { count: plugins.length })}
          </button>
          <button type="button" role="tab" aria-selected={tab === "add"} className={tabClass(tab === "add")} onClick={() => setTab("add")}>
            {t("settings.sections.plugins.pm_tabAdd")}
          </button>
        </div>

        {tab === "installed" && (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div role="radiogroup" className="flex gap-1 text-xs">
              {(["all", "on", "off"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={filter === option}
                  className={tabClass(filter === option)}
                  onClick={() => setFilter(option)}
                >
                  {t(`settings.sections.plugins.pm_filter_${option}`)}
                </button>
              ))}
            </div>
            {shown.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("settings.sections.plugins.pm_none")}</p>
            ) : (
              <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
                {shown.map((plugin) => {
                  const offHere = projectPath
                    ? !isPluginEnabledForProject({ ...plugin, enabled: true }, projectPath)
                    : false
                  return (
                    <li key={plugin.manifest.id} className="rounded-md border p-2.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">
                            {plugin.manifest.name}
                            <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                              {t(`activityPage.tags.${inferPluginTags(plugin.manifest)[0] ?? "maintenance"}`)}
                            </span>
                            <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                              {t(plugin.bundled
                                ? "settings.sections.plugins.pm_originBundled"
                                : "settings.sections.plugins.pm_originAdded")}
                            </span>
                          </p>
                          {plugin.manifest.description && (
                            <p className="mt-0.5 text-xs text-muted-foreground">{plugin.manifest.description}</p>
                          )}
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            onOpenChange(false)
                            onViewSettings(plugin.manifest.id)
                          }}
                        >
                          {t("settings.sections.plugins.pm_viewSettings")}
                        </Button>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={plugin.enabled}
                            disabled={busy}
                            onChange={(e) => act(() => setPluginEnabled(plugin.manifest.id, e.target.checked))}
                          />
                          {t("settings.sections.plugins.pm_onInApp")}
                        </label>
                        {projectPath && (
                          <label className="inline-flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={!offHere}
                              disabled={busy || !plugin.enabled}
                              onChange={(e) =>
                                act(() =>
                                  setPluginEnabled(plugin.manifest.id, e.target.checked, { scope: "project", projectPath }),
                                )
                              }
                            />
                            {t("settings.sections.plugins.pm_onInProject")}
                          </label>
                        )}
                        {!plugin.bundled && (
                          <Button size="sm" variant="ghost" className="ml-auto text-destructive" disabled={busy} onClick={() => remove(plugin)}>
                            <Trash2 className="mr-1 h-3 w-3" />
                            {t("settings.sections.plugins.pm_remove")}
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}

        {tab === "add" && (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">{t("settings.sections.plugins.pm_addExplain")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder={t("settings.sections.plugins.folderPathPlaceholder")}
                className="min-w-[14rem] flex-1"
              />
              <Button size="sm" variant="outline" disabled={busy || !folder.trim()} onClick={() => install(folder)}>
                {t("settings.sections.plugins.pm_addFromPath")}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  pickFolderDialog(t("settings.sections.plugins.pm_chooseFolder"))
                    .then((picked) => {
                      if (picked) install(picked)
                    })
                    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                }}
              >
                <FolderPlus className="mr-1.5 h-4 w-4" />
                {t("settings.sections.plugins.pm_chooseFolder")}
              </Button>
            </div>
            <div className="space-y-1 border-t pt-3">
              <p className="text-xs text-muted-foreground">{t("settings.sections.plugins.pm_reloadExplain")}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => act(() => reloadInstalledPlugins(), t("settings.sections.plugins.pm_reloaded"))}
              >
                <RefreshCw className="mr-1.5 h-4 w-4" />
                {t("settings.sections.plugins.pm_reload")}
              </Button>
            </div>
          </div>
        )}

        {notice && <p className="text-xs text-emerald-600">{notice}</p>}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  )
}
