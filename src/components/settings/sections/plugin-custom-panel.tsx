/**
 * Shows a settings panel that a plugin brings itself, as its own small web page inside the plugin's settings.
 * The page runs in a locked-down frame and talks to the app over a message channel. Through it, the panel can read and change the plugin's settings, save them, run plugin commands and open wiki pages.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { readPluginPanelSrcDoc, runInstalledPlugin } from "@/lib/plugin-client"
import { schemaDefaults, type InstalledPluginSummary } from "@/lib/plugins/manifest"
import { handlePanelBridgeRequest } from "@/lib/plugins/panel-bridge"
import { isRecord } from "@/rpc/params"
import { useWikiStore } from "@/stores/wiki-store"

/** Loads the plugin's panel page into a frame and answers the panel's requests once the frame has loaded. */
export function PluginCustomPanel({
  plugin,
  panelId,
  projectPath,
  values,
  onPatchValues,
  onSaveDraft,
}: {
  plugin: InstalledPluginSummary
  panelId: string
  projectPath?: string
  values: Record<string, unknown>
  onPatchValues: (patch: Record<string, unknown>) => void
  onSaveDraft: () => Promise<void>
}) {
  const { i18n } = useTranslation()
  const openPathInPreview = useWikiStore((s) => s.openPathInPreview)
  const [srcDoc, setSrcDoc] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const portRef = useRef<MessagePort | null>(null)
  const valuesRef = useRef(values)
  const revRef = useRef(1)

  useEffect(() => {
    valuesRef.current = values
    revRef.current += 1
  }, [values])

  useEffect(() => {
    let active = true
    setLoadError(null)
    setSrcDoc(null)
    readPluginPanelSrcDoc(plugin.manifest.id, panelId)
      .then((html) => {
        if (active) setSrcDoc(html)
      })
      .catch((err: unknown) => {
        if (active) setLoadError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      active = false
      portRef.current?.close()
      portRef.current = null
    }
  }, [plugin.manifest.id, panelId])

  const connectChannel = useCallback(() => {
    portRef.current?.close()
    portRef.current = null
    const win = iframeRef.current?.contentWindow
    if (!win) return

    const channel = new MessageChannel()
    const port1 = channel.port1
    portRef.current = port1

    const defaults = schemaDefaults(plugin.manifest, plugin.configSchema)

    port1.onmessage = (ev: MessageEvent<unknown>) => {
      const msg = ev.data
      if (!isRecord(msg) || msg.id === undefined || typeof msg.method !== "string") return
      const reqId = msg.id
      const method = msg.method
      const params = msg.params

      handlePanelBridgeRequest(
        {
          manifest: plugin.manifest,
          schema: plugin.configSchema,
          readDraft: () => ({
            values: valuesRef.current,
            defaults,
            draftRevision: revRef.current,
          }),
          patchDraft: (patch) => {
            const next = { ...valuesRef.current, ...patch }
            valuesRef.current = next
            revRef.current += 1
            onPatchValues(patch)
            return next
          },
          saveDraft: onSaveDraft,
          invokeAction: async (command, draftValues) => {
            if (!projectPath) {
              throw new Error("Open a project before running this plugin command")
            }
            const cmdSpec = plugin.manifest.commands.find((c) => c.id === command)
            return runInstalledPlugin({
              pluginId: plugin.manifest.id,
              projectPath,
              command,
              dryRun: cmdSpec?.preview === true,
              trigger: "panel",
            }).then((res) => ({ ...res, appliedOverrides: Object.keys(draftValues).length }))
          },
          getTheme: () => ({
            theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
            language: i18n.language,
          }),
          openWikiPage: (relWikiPath) => {
            if (projectPath) {
              openPathInPreview(`${projectPath}/${relWikiPath}`)
            }
          },
        },
        method,
        params,
      )
        .then((result) => {
          port1.postMessage({ id: reqId, result })
        })
        .catch((err: unknown) => {
          port1.postMessage({
            id: reqId,
            error: err instanceof Error ? err.message : String(err),
          })
        })
    }

    win.postMessage({ type: "llm-wiki-panel-init" }, "*", [channel.port2])
  }, [plugin.manifest, plugin.configSchema, projectPath, i18n.language, onPatchValues, onSaveDraft, openPathInPreview])

  if (loadError) {
    return <p className="text-xs text-destructive">{loadError}</p>
  }
  if (!srcDoc) {
    return <p className="text-xs text-muted-foreground">Loading panel...</p>
  }

  return (
    <iframe
      ref={iframeRef}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      title={plugin.manifest.name}
      onLoad={connectChannel}
      className="h-80 w-full rounded-md border bg-background"
    />
  )
}
