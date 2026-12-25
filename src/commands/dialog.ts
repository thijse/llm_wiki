import { open } from "@tauri-apps/plugin-dialog"

/** Asks the user for a folder; null when they cancel. */
export async function pickFolder(title: string): Promise<string | null> {
  const folder = await open({ directory: true, multiple: false, title })
  return typeof folder === "string" ? folder : null
}
