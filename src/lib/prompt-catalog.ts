/**
 * All prompts of the installed plugins in one list, for the settings page that shows every prompt and for the
 * "used by" line of the shared prompt text. A prompt is saved on its own, so the plugin's other settings stay.
 */
import type { ModelRole } from "@/lib/llm-task-routing"
import { getPluginSettings, listInstalledPlugins, savePluginSettings } from "@/lib/plugin-client"
import { isPluginEnabledForProject } from "@/lib/plugins/manifest"

export interface PromptCatalogEntry {
  pluginId: string
  pluginName: string
  enabled: boolean
  id: string
  title: string
  description?: string
  role: ModelRole
  text: string
  defaultText: string
}

/** Every prompt of every installed plugin, with the text that applies to this project. */
export async function loadPromptCatalog(projectPath?: string): Promise<PromptCatalogEntry[]> {
  const plugins = (await listInstalledPlugins()).filter((plugin) => plugin.manifest.prompts.length > 0)
  const snapshots = await Promise.all(plugins.map((plugin) => getPluginSettings(plugin.manifest.id, projectPath)))
  return plugins.flatMap((plugin, index) =>
    plugin.manifest.prompts.map((spec) => ({
      pluginId: plugin.manifest.id,
      pluginName: plugin.manifest.name,
      enabled: isPluginEnabledForProject(plugin, projectPath),
      id: spec.id,
      title: spec.title,
      description: spec.description,
      role: spec.role,
      text: snapshots[index].effectivePrompts[spec.id] ?? "",
      defaultText: snapshots[index].defaultPrompts[spec.id] ?? "",
    })),
  )
}

/** Saves one plugin prompt for this project (or for all projects without one), keeping its other settings. */
export async function savePluginPrompt(pluginId: string, promptId: string, text: string, projectPath?: string): Promise<void> {
  const snapshot = await getPluginSettings(pluginId, projectPath)
  await savePluginSettings({
    pluginId,
    scope: projectPath ? "project" : "global",
    projectPath,
    prompts: { ...snapshot.effectivePrompts, [promptId]: text },
  })
}
