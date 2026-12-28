import { onWorkerEvent, workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import type { InstalledPluginSummary } from "@/lib/plugins/manifest"
import type {
  ActivityTriggerConfig,
  ActivityTriggerRuntimeState,
} from "@/lib/plugins/trigger-schedule"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { isRecord } from "@/rpc/params"
import type { PluginSettingsSnapshot } from "@/worker/plugin-registry"
import type { PluginHealthResult, PluginRunResult } from "@/worker/plugin-runner"

export type { ActivityTriggerConfig, ActivityTriggerRuntimeState }

const PLUGIN_RUN_TIMEOUT_MS = 60 * 60_000

function ensureWorkerEnabled(): void {
  if (queueMode() !== "worker") {
    throw new Error("Turn on the background worker to install or run external plugins.")
  }
}

export async function listInstalledPlugins(): Promise<InstalledPluginSummary[]> {
  if (queueMode() !== "worker") return []
  return workerCall<InstalledPluginSummary[]>("plugins.list", {})
}

export async function reloadInstalledPlugins(): Promise<InstalledPluginSummary[]> {
  ensureWorkerEnabled()
  return workerCall<InstalledPluginSummary[]>("plugins.reload", {})
}

export async function installPluginFromFolder(sourceDir: string): Promise<InstalledPluginSummary> {
  ensureWorkerEnabled()
  return workerCall<InstalledPluginSummary>("plugins.install", { sourceDir }, 60_000)
}

export async function setPluginEnabled(
  pluginId: string,
  enabled: boolean,
  options?: { scope?: "global" | "project"; projectPath?: string },
): Promise<InstalledPluginSummary> {
  ensureWorkerEnabled()
  return workerCall<InstalledPluginSummary>("plugins.setEnabled", {
    pluginId,
    enabled,
    ...(options?.scope ? { scope: options.scope } : {}),
    ...(options?.projectPath ? { projectPath: options.projectPath } : {}),
  })
}

export async function uninstallPlugin(pluginId: string): Promise<void> {
  ensureWorkerEnabled()
  await workerCall("plugins.uninstall", { pluginId })
}

export async function getPluginSettings(
  pluginId: string,
  projectPath?: string,
): Promise<PluginSettingsSnapshot> {
  ensureWorkerEnabled()
  return workerCall<PluginSettingsSnapshot>("plugins.getSettings", { pluginId, projectPath })
}

export async function savePluginSettings(options: {
  pluginId: string
  scope: "global" | "project"
  projectPath?: string
  values: Record<string, unknown>
  prompts?: Record<string, string>
}): Promise<PluginSettingsSnapshot> {
  ensureWorkerEnabled()
  return workerCall<PluginSettingsSnapshot>("plugins.saveSettings", options)
}

export interface ManagedPluginFileSnapshot {
  id: string
  path: string
  scope: "project" | "plugin"
  exists: boolean
  text: string
  defaultText: string
  data: unknown
}

export async function readPluginManagedFile(
  pluginId: string,
  fileId: string,
  projectPath?: string,
): Promise<ManagedPluginFileSnapshot> {
  ensureWorkerEnabled()
  return workerCall<ManagedPluginFileSnapshot>("plugins.readManagedFile", {
    pluginId,
    fileId,
    projectPath,
  })
}

export async function savePluginManagedFile(options: {
  pluginId: string
  fileId: string
  projectPath?: string
  text: string
}): Promise<{ id: string; path: string; text: string; data: unknown }> {
  ensureWorkerEnabled()
  return workerCall<{ id: string; path: string; text: string; data: unknown }>(
    "plugins.saveManagedFile",
    options,
  )
}

export async function checkPluginHealth(
  pluginId: string,
  projectPath: string,
): Promise<PluginHealthResult> {
  ensureWorkerEnabled()
  return workerCall<PluginHealthResult>("plugins.healthCheck", { pluginId, projectPath }, 30_000)
}

export async function runInstalledPlugin(options: {
  pluginId: string
  projectPath: string
  command?: string
  trigger?: string
  dryRun?: boolean
  checkHealthFirst?: boolean
  idempotencyKey?: string
}): Promise<PluginRunResult> {
  ensureWorkerEnabled()
  await pushSettingsToWorker()
  return workerCall<PluginRunResult>("plugins.run", options, PLUGIN_RUN_TIMEOUT_MS)
}

export function subscribePluginChanges(listener: () => void): () => void {
  let disposed = false
  let unlisten: (() => void) | null = null
  onWorkerEvent((event) => {
    if (!disposed && isRecord(event) && event.topic === "plugins.changed") {
      listener()
    }
  })
    .then((off) => {
      if (disposed) off()
      else unlisten = off
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    unlisten?.()
  }
}

export async function readPluginPanelSrcDoc(
  pluginId: string,
  panelId?: string,
): Promise<string> {
  ensureWorkerEnabled()
  const res = await workerCall<{ srcDoc?: string }>("plugins.readPanel", { pluginId, panelId })
  if (typeof res.srcDoc !== "string") {
    throw new Error("Plugin panel HTML could not be loaded")
  }
  return res.srcDoc
}

export async function pauseAutomationTarget(targetId: string, projectPath: string): Promise<void> {
  ensureWorkerEnabled()
  await workerCall("automation.pause", { targetId, projectPath })
}

export async function resumeAutomationTarget(targetId: string, projectPath: string): Promise<void> {
  ensureWorkerEnabled()
  await workerCall("automation.resume", { targetId, projectPath })
}

export async function isAutomationTargetPaused(
  targetId: string,
  projectPath: string,
): Promise<boolean> {
  if (queueMode() !== "worker") return false
  const res = await workerCall<{ paused?: boolean }>("automation.isPaused", { targetId, projectPath })
  return res.paused === true
}

export async function getAutomationTriggers(): Promise<Record<string, ActivityTriggerConfig>> {
  if (queueMode() !== "worker") return {}
  return workerCall<Record<string, ActivityTriggerConfig>>("automation.getTriggers", {})
}

export async function getAutomationRuntimeStates(
  projectPath: string,
): Promise<Record<string, ActivityTriggerRuntimeState>> {
  if (queueMode() !== "worker" || !projectPath) return {}
  return workerCall<Record<string, ActivityTriggerRuntimeState>>("automation.getRuntimeStates", {
    projectPath,
  })
}

export async function setAutomationTrigger(
  options: { targetId: string } & ActivityTriggerConfig,
): Promise<Record<string, ActivityTriggerConfig>> {
  ensureWorkerEnabled()
  const { targetId, ...config } = options
  return workerCall<Record<string, ActivityTriggerConfig>>("automation.setTrigger", {
    targetId,
    config,
  })
}
