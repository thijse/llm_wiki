/** Lets another page open the settings on a given section (the settings page starts there). */
let requested: string | null = null
let requestedPlugin: string | null = null

export function requestSettingsSection(section: string, pluginId?: string): void {
  requested = section
  if (pluginId) requestedPlugin = pluginId
}

/** Returns the requested section once, then forgets it. */
export function takeSettingsSection(): string | null {
  const section = requested
  requested = null
  return section
}

export function takeRequestedPluginId(): string | null {
  const id = requestedPlugin
  requestedPlugin = null
  return id
}
