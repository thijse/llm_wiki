/**
 * The app window's way to manage plugins and their automatic runs. Plugins live
 * in the background worker, so every function here sends a request to the worker.
 */
import { onWorkerEvent, workerCall } from "@/commands/worker"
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

/** Returns the plugins the worker knows about. */
export async function listInstalledPlugins(): Promise<InstalledPluginSummary[]> {
  return workerCall<InstalledPluginSummary[]>("plugins.list", {})
}

/** Asks the worker to read the plugin folders again and returns the new list. */
export async function reloadInstalledPlugins(): Promise<InstalledPluginSummary[]> {
  return workerCall<InstalledPluginSummary[]>("plugins.reload", {})
}

/** Installs the plugin found in the given folder; waits up to one minute. */
export async function installPluginFromFolder(sourceDir: string): Promise<InstalledPluginSummary> {
  return workerCall<InstalledPluginSummary>("plugins.install", { sourceDir }, 60_000)
}

/** Turns a plugin on or off, for all projects or for one project only. */
export async function setPluginEnabled(
  pluginId: string,
  enabled: boolean,
  options?: { scope?: "global" | "project"; projectPath?: string },
): Promise<InstalledPluginSummary> {
  return workerCall<InstalledPluginSummary>("plugins.setEnabled", {
    pluginId,
    enabled,
    ...(options?.scope ? { scope: options.scope } : {}),
    ...(options?.projectPath ? { projectPath: options.projectPath } : {}),
  })
}

/** Asks the worker to remove an installed plugin. */
export async function uninstallPlugin(pluginId: string): Promise<void> {
  await workerCall("plugins.uninstall", { pluginId })
}

/** Reads a plugin's settings, including the project's values when a project path is given. */
export async function getPluginSettings(
  pluginId: string,
  projectPath?: string,
): Promise<PluginSettingsSnapshot> {
  return workerCall<PluginSettingsSnapshot>("plugins.getSettings", { pluginId, projectPath })
}

/** Saves a plugin's setting values and prompts for all projects or for one project. */
export async function savePluginSettings(options: {
  pluginId: string
  scope: "global" | "project"
  projectPath?: string
  /** Left out to save only the prompts and keep the stored setting values. */
  values?: Record<string, unknown>
  prompts?: Record<string, string>
}): Promise<PluginSettingsSnapshot> {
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

/** Reads a file that a plugin lets the user edit in the app, with its default text and whether it exists yet. */
export async function readPluginManagedFile(
  pluginId: string,
  fileId: string,
  projectPath?: string,
): Promise<ManagedPluginFileSnapshot> {
  return workerCall<ManagedPluginFileSnapshot>("plugins.readManagedFile", {
    pluginId,
    fileId,
    projectPath,
  })
}

/**
 * Saves a plugin's user-editable file: either the full text, or new data that is written below the file's
 * existing comment header.
 */
export async function savePluginManagedFile(options: {
  pluginId: string
  fileId: string
  projectPath?: string
} & ({ text: string } | { data: unknown })): Promise<{ id: string; path: string; text: string; data: unknown }> {
  return workerCall<{ id: string; path: string; text: string; data: unknown }>(
    "plugins.saveManagedFile",
    options,
  )
}

/** Runs the plugin's health check for a project; waits up to 30 seconds. */
export async function checkPluginHealth(
  pluginId: string,
  projectPath: string,
): Promise<PluginHealthResult> {
  return workerCall<PluginHealthResult>("plugins.healthCheck", { pluginId, projectPath }, 30_000)
}

/** Sends the current settings to the worker, then runs a plugin command and waits up to one hour for the result. */
export async function runInstalledPlugin(options: {
  pluginId: string
  projectPath: string
  command?: string
  trigger?: string
  dryRun?: boolean
  checkHealthFirst?: boolean
  idempotencyKey?: string
}): Promise<PluginRunResult> {
  await pushSettingsToWorker()
  return workerCall<PluginRunResult>("plugins.run", options, PLUGIN_RUN_TIMEOUT_MS)
}

/** Calls the listener whenever the worker reports that plugins changed; returns a function that stops listening. */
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

/** Returns the HTML page of a plugin panel; throws when the worker returns none. */
export async function readPluginPanelSrcDoc(
  pluginId: string,
  panelId?: string,
): Promise<string> {
  const res = await workerCall<{ srcDoc?: string }>("plugins.readPanel", { pluginId, panelId })
  if (typeof res.srcDoc !== "string") {
    throw new Error("Plugin panel HTML could not be loaded")
  }
  return res.srcDoc
}

/** Pauses the automatic runs of one plugin or activity in a project. */
export async function pauseAutomationTarget(targetId: string, projectPath: string): Promise<void> {
  await workerCall("automation.pause", { targetId, projectPath })
}

/** Lets the automatic runs of one plugin or activity in a project start again. */
export async function resumeAutomationTarget(targetId: string, projectPath: string): Promise<void> {
  await workerCall("automation.resume", { targetId, projectPath })
}

/** True only when the worker confirms that automatic runs are paused for this target. */
export async function isAutomationTargetPaused(
  targetId: string,
  projectPath: string,
): Promise<boolean> {
  const res = await workerCall<{ paused?: boolean }>("automation.isPaused", { targetId, projectPath })
  return res.paused === true
}

/** Returns the trigger settings (when to run automatically) for every target. */
export async function getAutomationTriggers(): Promise<Record<string, ActivityTriggerConfig>> {
  return workerCall<Record<string, ActivityTriggerConfig>>("automation.getTriggers", {})
}

/** Returns the run state of every automatic trigger in a project; an empty object when no project is open. */
export async function getAutomationRuntimeStates(
  projectPath: string,
): Promise<Record<string, ActivityTriggerRuntimeState>> {
  if (!projectPath) return {}
  return workerCall<Record<string, ActivityTriggerRuntimeState>>("automation.getRuntimeStates", {
    projectPath,
  })
}

/** Saves the trigger settings for one target and returns the updated settings of all targets. */
export async function setAutomationTrigger(
  options: { targetId: string } & ActivityTriggerConfig,
): Promise<Record<string, ActivityTriggerConfig>> {
  const { targetId, ...config } = options
  return workerCall<Record<string, ActivityTriggerConfig>>("automation.setTrigger", {
    targetId,
    config,
  })
}
