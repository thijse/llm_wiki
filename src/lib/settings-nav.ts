/** Lets another page open the settings on a given section (the settings page starts there). */
let requested: string | null = null

export function requestSettingsSection(section: string): void {
  requested = section
}

/** Returns the requested section once, then forgets it. */
export function takeSettingsSection(): string | null {
  const section = requested
  requested = null
  return section
}
