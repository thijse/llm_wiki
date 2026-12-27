import { isTauri } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import type { NativeDragDropEventSource } from "@/lib/source-drop-import"

/** The app window's native file drop events, or null outside the desktop app. */
export function windowDragDropSource(): NativeDragDropEventSource | null {
  return isTauri() ? getCurrentWindow() : null
}
