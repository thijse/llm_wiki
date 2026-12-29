/**
 * Native operating system dialogs that the window shows through the Tauri dialog plugin.
 */
import { open } from "@tauri-apps/plugin-dialog"

/** Shows the system folder picker and returns the chosen folder, or null when the user cancels. */
export async function pickFolderDialog(title?: string): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  })
  return typeof selected === "string" ? selected : null
}
