import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { FolderPlus, KeyRound, RefreshCw, RotateCcw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { pickFolderDialog } from "@/commands/dialog"
import {
  deletePluginCredential,
  getPluginCredentialStatus,
  setPluginCredential,
  type CredentialStatus,
} from "@/commands/plugins"
import { queueMode } from "@/lib/ingest-queue-client"
import {
  checkPluginHealth,
  getPluginSettings,
  installPluginFromFolder,
  listInstalledPlugins,
  reloadInstalledPlugins,
  savePluginSettings,
  setPluginEnabled,
  subscribePluginChanges,
  uninstallPlugin,
} from "@/lib/plugin-client"
import type {
  InstalledPluginSummary,
  PluginConfigProperty,
  PluginConfigSchema,
  PluginUiSchema,
} from "@/lib/plugins/manifest"
import { takeRequestedPluginId } from "@/lib/settings-nav"
import { useWikiStore } from "@/stores/wiki-store"
import { PluginCustomPanel } from "./plugin-custom-panel"

function orderedFields(
  schema: PluginConfigSchema,
  uiSchema: PluginUiSchema | null,
): Array<{ groupTitle?: string; keys: string[] }> {
  const allKeys = Object.keys(schema.properties)
  if (!uiSchema || uiSchema.groups.length === 0) {
    return [{ keys: allKeys }]
  }
  const seen = new Set<string>()
  const groups: Array<{ groupTitle?: string; keys: string[] }> = []
  for (const g of uiSchema.groups) {
    const valid = g.fields.filter((f) => Object.prototype.hasOwnProperty.call(schema.properties, f))
    for (const f of valid) seen.add(f)
    if (valid.length > 0) groups.push({ groupTitle: g.title, keys: valid })
  }
  const rest = allKeys.filter((k) => !seen.has(k))
  if (rest.length > 0) groups.push({ keys: rest })
  return groups
}

function CredentialFieldRow({
  pluginId,
  fieldKey,
  prop,
}: {
  pluginId: string
  fieldKey: string
  prop: PluginConfigProperty
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<CredentialStatus>({ isSet: false, updatedAt: null })
  const [draftSecret, setDraftSecret] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const next = await getPluginCredentialStatus(pluginId, fieldKey)
    setStatus(next)
  }, [pluginId, fieldKey])

  useEffect(() => {
    refresh().catch((e: unknown) => setErr(String(e)))
  }, [refresh])

  const handleSaveSecret = () => {
    if (!draftSecret.trim()) return
    setBusy(true)
    setErr(null)
    setPluginCredential(pluginId, fieldKey, draftSecret)
      .then((next) => {
        setStatus(next)
        setDraftSecret("")
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  const handleClearSecret = () => {
    setBusy(true)
    setErr(null)
    deletePluginCredential(pluginId, fieldKey)
      .then(() => setStatus({ isSet: false, updatedAt: null }))
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="space-y-1.5 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <Label className="flex items-center gap-1.5">
          <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
          {prop.title ?? fieldKey}
        </Label>
        <span className="text-xs text-muted-foreground">
          {status.isSet
            ? status.updatedAt
              ? t("settings.sections.plugins.credentialSetAt", {
                  date: new Date(status.updatedAt).toLocaleString(),
                })
              : t("settings.sections.plugins.credentialSet")
            : t("settings.sections.plugins.credentialNotSet")}
        </span>
      </div>
      {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
      <div className="flex items-center gap-2">
        <Input
          type="password"
          value={draftSecret}
          onChange={(e) => setDraftSecret(e.target.value)}
          placeholder={t("settings.sections.plugins.credentialPlaceholder")}
        />
        <Button size="sm" variant="outline" disabled={busy || !draftSecret.trim()} onClick={handleSaveSecret}>
          {t("settings.sections.plugins.credentialSave")}
        </Button>
        {status.isSet && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={handleClearSecret}>
            {t("settings.sections.plugins.credentialClear")}
          </Button>
        )}
      </div>
      {err && <p className="text-xs text-destructive">{err}</p>}
    </div>
  )
}

function SchemaFieldInput({
  fieldKey,
  prop,
  value,
  onChange,
}: {
  fieldKey: string
  prop: PluginConfigProperty
  value: unknown
  onChange: (next: unknown) => void
}) {
  const { t } = useTranslation()
  const label = prop.title ?? fieldKey

  if (prop.type === "boolean") {
    const checked = value === true
    return (
      <div className="flex items-center justify-between gap-4 py-1">
        <div>
          <Label>{label}</Label>
          {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        </div>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="h-4 w-4 rounded border"
        />
      </div>
    )
  }

  if (prop.enum && prop.enum.length > 0) {
    const strVal = typeof value === "string" ? value : (prop.enum[0] ?? "")
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <select
          value={strVal}
          onChange={(e) => onChange(e.target.value)}
          className="flex h-9 w-full rounded-md border bg-background px-3 py-1 text-sm"
        >
          {prop.enum.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      </div>
    )
  }

  if (prop.format === "model-role") {
    const roleVal = typeof value === "string" ? value : "light"
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <select
          value={roleVal}
          onChange={(e) => onChange(e.target.value)}
          className="flex h-9 w-full rounded-md border bg-background px-3 py-1 text-sm"
        >
          <option value="light">light</option>
          <option value="heavy">heavy</option>
          <option value="vision">vision</option>
        </select>
      </div>
    )
  }

  if (prop.type === "number" || prop.type === "integer") {
    const numVal = typeof value === "number" ? String(value) : ""
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <Input
          type="number"
          min={prop.minimum}
          max={prop.maximum}
          step={prop.type === "integer" ? 1 : "any"}
          value={numVal}
          onChange={(e) => {
            const raw = e.target.value
            if (raw === "") {
              onChange(undefined)
              return
            }
            const parsed = prop.type === "integer" ? Number.parseInt(raw, 10) : Number.parseFloat(raw)
            if (!Number.isNaN(parsed)) onChange(parsed)
          }}
        />
      </div>
    )
  }

  if (prop.type === "array") {
    const listText = Array.isArray(value) ? value.map(String).join(", ") : ""
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <Input
          value={listText}
          onChange={(e) =>
            onChange(
              e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        />
      </div>
    )
  }

  const strVal = typeof value === "string" ? value : ""
  if (prop.format === "path") {
    const browse = () => {
      pickFolderDialog(label)
        .then((picked) => {
          if (picked) onChange(picked)
        })
        .catch((err: unknown) => console.error("[Plugins] folder picker failed:", err))
    }
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <div className="flex gap-2">
          <Input value={strVal} onChange={(e) => onChange(e.target.value)} />
          <Button size="sm" variant="outline" onClick={browse}>
            {t("settings.sections.plugins.browseFolder")}
          </Button>
        </div>
      </div>
    )
  }

  if (prop.format === "prompt") {
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
        <textarea
          rows={4}
          value={strVal}
          onChange={(e) => onChange(e.target.value)}
          className="w-full rounded-md border bg-background p-2 font-mono text-xs"
        />
      </div>
    )
  }

  return (
    <div className="space-y-1">
      <Label>{label}</Label>
      {prop.description && <p className="text-xs text-muted-foreground">{prop.description}</p>}
      <Input value={strVal} onChange={(e) => onChange(e.target.value)} />
    </div>
  )
}

export function PluginDetailPanel({
  plugin,
  projectPath,
  onToggleEnabled,
  onUninstall,
}: {
  plugin: InstalledPluginSummary
  projectPath?: string
  onToggleEnabled: (enabled: boolean) => void
  onUninstall: () => void
}) {
  const { t } = useTranslation()
  const [scope, setScope] = useState<"global" | "project">(projectPath ? "project" : "global")
  const [viewMode, setViewMode] = useState<"form" | "panel">("form")
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [prompts, setPrompts] = useState<Record<string, string>>({})
  const [defaultPrompts, setDefaultPrompts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [savedMsg, setSavedMsg] = useState(false)
  const [healthText, setHealthText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const firstPanel = plugin.manifest.panels?.[0] ?? null

  useEffect(() => {
    setViewMode("form")
  }, [plugin.manifest.id])

  const loadSnapshot = useCallback(async () => {
    setError(null)
    const snap = await getPluginSettings(plugin.manifest.id, projectPath)
    const base = scope === "project" && projectPath
      ? { ...snap.defaults, ...snap.global, ...snap.project }
      : { ...snap.defaults, ...snap.global }
    setValues(base)
    setPrompts(snap.effectivePrompts)
    setDefaultPrompts(snap.defaultPrompts)
  }, [plugin.manifest.id, projectPath, scope])

  useEffect(() => {
    loadSnapshot().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [loadSnapshot])

  const persistDraft = useCallback(async () => {
    await savePluginSettings({
      pluginId: plugin.manifest.id,
      scope: scope === "project" && projectPath ? "project" : "global",
      projectPath,
      values,
      prompts,
    })
  }, [plugin.manifest.id, scope, projectPath, values, prompts])

  const handleSave = () => {
    setSaving(true)
    setError(null)
    setSavedMsg(false)
    persistDraft()
      .then(() => {
        setSavedMsg(true)
        setTimeout(() => setSavedMsg(false), 2000)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false))
  }

  const handleHealth = () => {
    if (!projectPath) return
    setHealthText("...")
    checkPluginHealth(plugin.manifest.id, projectPath)
      .then((res) => {
        setHealthText(
          res.healthy
            ? t("settings.sections.plugins.healthOk")
            : res.reason ?? t("settings.sections.plugins.healthFailed"),
        )
      })
      .catch((e: unknown) => setHealthText(e instanceof Error ? e.message : String(e)))
  }

  const groups = plugin.configSchema ? orderedFields(plugin.configSchema, plugin.uiSchema) : []

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="font-medium">
            {plugin.manifest.name}{" "}
            <span className="text-xs font-normal text-muted-foreground">v{plugin.manifest.version}</span>
          </h4>
          {plugin.manifest.description && (
            <p className="mt-0.5 text-xs text-muted-foreground">{plugin.manifest.description}</p>
          )}
          <p className="mt-1 text-[11px] text-muted-foreground">
            ID: {plugin.manifest.id} · Runtime: {plugin.manifest.runtime.kind}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {plugin.manifest.healthCheck && projectPath && (
            <Button size="sm" variant="outline" onClick={handleHealth}>
              {t("settings.sections.plugins.checkHealth")}
            </Button>
          )}
          <Button
            size="sm"
            variant={plugin.enabled ? "outline" : "default"}
            onClick={() => onToggleEnabled(!plugin.enabled)}
          >
            {plugin.enabled
              ? t("settings.sections.plugins.disable")
              : t("settings.sections.plugins.enable")}
          </Button>
          {plugin.bundled ? (
            <span className="rounded bg-muted px-2 py-1 text-[11px] text-muted-foreground">
              {t("settings.sections.plugins.bundledBadge")}
            </span>
          ) : (
            <Button size="sm" variant="ghost" onClick={onUninstall} title={t("settings.sections.plugins.uninstall")}>
              <Trash2 className="h-4 w-4 text-destructive" />
            </Button>
          )}
        </div>
      </div>

      {healthText && <p className="text-xs text-muted-foreground">{healthText}</p>}

      {plugin.promptWarnings.map((warn) => (
        <p key={warn} className="text-xs text-amber-600 dark:text-amber-400">
          {warn}
        </p>
      ))}

      {projectPath && (
        <div className="flex gap-1 rounded-md bg-muted p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setScope("project")}
            className={`flex-1 rounded py-1 ${scope === "project" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
          >
            {t("settings.sections.plugins.scopeProject")}
          </button>
          <button
            type="button"
            onClick={() => setScope("global")}
            className={`flex-1 rounded py-1 ${scope === "global" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
          >
            {t("settings.sections.plugins.scopeGlobal")}
          </button>
        </div>
      )}

      {firstPanel && (
        <div className="flex gap-1 rounded-md bg-muted p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setViewMode("form")}
            className={`flex-1 rounded py-1 ${viewMode === "form" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
          >
            {t("settings.sections.plugins.viewForm")}
          </button>
          <button
            type="button"
            onClick={() => setViewMode("panel")}
            className={`flex-1 rounded py-1 ${viewMode === "panel" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
          >
            {firstPanel.title || t("settings.sections.plugins.viewCustomPanel")}
          </button>
        </div>
      )}

      {viewMode === "panel" && firstPanel ? (
        <PluginCustomPanel
          plugin={plugin}
          panelId={firstPanel.id}
          projectPath={projectPath}
          values={values}
          onPatchValues={(patch) => setValues((prev) => ({ ...prev, ...patch }))}
          onSaveDraft={persistDraft}
        />
      ) : (
        plugin.configSchema && groups.map((group, gIdx) => (
          <div key={group.groupTitle ?? `group-${gIdx}`} className="space-y-3">
            {group.groupTitle && (
              <h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {group.groupTitle}
              </h5>
            )}
            {group.keys.map((key) => {
              const prop = plugin.configSchema?.properties[key]
              if (!prop) return null
              if (prop.format === "secret") {
                return (
                  <CredentialFieldRow
                    key={key}
                    pluginId={plugin.manifest.id}
                    fieldKey={key}
                    prop={prop}
                  />
                )
              }
              return (
                <SchemaFieldInput
                  key={key}
                  fieldKey={key}
                  prop={prop}
                  value={values[key]}
                  onChange={(next) => setValues((prev) => ({ ...prev, [key]: next }))}
                />
              )
            })}
          </div>
        ))
      )}

      {plugin.manifest.prompts.length > 0 && (
        <div className="space-y-3 border-t pt-3">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("settings.sections.plugins.promptsHeading")}
          </h5>
          {plugin.manifest.prompts.map((promptSpec) => (
            <div key={promptSpec.id} className="space-y-1">
              <div className="flex items-center justify-between">
                <Label>
                  {promptSpec.title}{" "}
                  <span className="text-xs font-normal text-muted-foreground">({promptSpec.role})</span>
                </Label>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setPrompts((prev) => ({
                      ...prev,
                      [promptSpec.id]: defaultPrompts[promptSpec.id] ?? "",
                    }))
                  }
                >
                  <RotateCcw className="mr-1 h-3 w-3" />
                  {t("settings.sections.plugins.restoreDefaultPrompt")}
                </Button>
              </div>
              {promptSpec.description && (
                <p className="text-xs text-muted-foreground">{promptSpec.description}</p>
              )}
              <textarea
                rows={4}
                value={prompts[promptSpec.id] ?? ""}
                onChange={(e) =>
                  setPrompts((prev) => ({ ...prev, [promptSpec.id]: e.target.value }))
                }
                className="w-full rounded-md border bg-background p-2 font-mono text-xs"
              />
            </div>
          ))}
        </div>
      )}

      {error && <p className="text-xs text-destructive">{error}</p>}

      {(plugin.configSchema || plugin.manifest.prompts.length > 0) && (
        <div className="flex items-center justify-end gap-3 border-t pt-3">
          {savedMsg && (
            <span className="text-xs text-emerald-600">{t("settings.savedTick")}</span>
          )}
          <Button size="sm" disabled={saving} onClick={handleSave}>
            {t("settings.save")}
          </Button>
        </div>
      )}
    </div>
  )
}

export function PluginsSection() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [plugins, setPlugins] = useState<InstalledPluginSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(() => takeRequestedPluginId())
  const [folderInput, setFolderInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workerActive = queueMode() === "worker"

  const refresh = useCallback(async () => {
    if (!workerActive) {
      setPlugins([])
      return
    }
    const list = await listInstalledPlugins()
    setPlugins(list)
    setSelectedId((prev) => {
      if (prev && list.some((p) => p.manifest.id === prev)) return prev
      return list[0]?.manifest.id ?? null
    })
  }, [workerActive])

  useEffect(() => {
    refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
    return subscribePluginChanges(() => {
      refresh().catch(() => undefined)
    })
  }, [refresh])

  const installDir = (dir: string) => {
    const trimmed = dir.trim()
    if (!trimmed) return
    setBusy(true)
    setError(null)
    installPluginFromFolder(trimmed)
      .then(async (installed) => {
        setFolderInput("")
        const list = await listInstalledPlugins()
        setPlugins(list)
        setSelectedId(installed.manifest.id)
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

  const selected = plugins.find((p) => p.manifest.id === selectedId) ?? null

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-base font-semibold">{t("settings.sections.plugins.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.plugins.description")}
        </p>
      </div>

      {!workerActive && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          {t("settings.sections.plugins.workerRequired")}
        </div>
      )}

      {workerActive && (
        <>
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

          {plugins.length === 0 ? (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              {t("settings.sections.plugins.empty")}
            </p>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-1.5">
                {plugins.map((p) => (
                  <button
                    key={p.manifest.id}
                    type="button"
                    onClick={() => setSelectedId(p.manifest.id)}
                    className={`rounded-md border px-3 py-1.5 text-xs ${
                      selected?.manifest.id === p.manifest.id
                        ? "border-primary bg-primary/10 font-medium"
                        : "hover:bg-muted"
                    }`}
                  >
                    {p.manifest.name}
                    {!p.enabled && ` (${t("settings.sections.plugins.disabledBadge")})`}
                  </button>
                ))}
              </div>

              {selected && (
                <PluginDetailPanel
                  plugin={selected}
                  projectPath={project?.path}
                  onToggleEnabled={(enabled) => {
                    setPluginEnabled(selected.manifest.id, enabled)
                      .then(() => refresh())
                      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                  }}
                  onUninstall={() => {
                    uninstallPlugin(selected.manifest.id)
                      .then(() => refresh())
                      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                  }}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
