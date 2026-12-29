/**
 * Switches the app between light and dark colours. The "system" choice follows the computer's setting and
 * changes along with it. The native window frame is kept in the same colours.
 */
import { loadTheme } from "@/lib/project-store"
import { getCurrentWindow, type Theme as NativeTheme } from "@tauri-apps/api/window"

export type AppTheme = "light" | "dark" | "system"

let activeTheme: AppTheme = "system"
let mediaQuery: MediaQueryList | null = null
let mediaListenerInstalled = false

/** True when the computer is set to dark mode. */
function systemPrefersDark(): boolean {
  return window.matchMedia("(prefers-color-scheme: dark)").matches
}

/** True when the page runs inside the desktop app rather than a plain browser. */
function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window || "__TAURI__" in window
}

/** Sets the desktop window's own theme and background colour; failures are only logged. */
function syncNativeWindowTheme(resolved: NativeTheme): void {
  if (!isTauriRuntime()) return
  const win = getCurrentWindow()
  const background = resolved === "dark" ? "#27282b" : "#ffffff"
  void win.setTheme(resolved).catch((err) => {
    console.warn("[theme] failed to sync native window theme:", err)
  })
  void win.setBackgroundColor(background).catch((err) => {
    console.warn("[theme] failed to sync native window background:", err)
  })
}

/** Applies the chosen theme to the page and the window, working out "system" from the computer's setting. */
export function applyTheme(theme: AppTheme): void {
  activeTheme = theme
  const root = document.documentElement
  const resolved = theme === "system"
    ? systemPrefersDark()
      ? "dark"
      : "light"
    : theme

  root.classList.remove("light", "dark")
  root.classList.add(resolved)
  root.dataset.theme = theme
  syncNativeWindowTheme(resolved)
}

/** Starts following changes to the computer's dark mode while the "system" theme is chosen. Safe to call twice. */
export function watchSystemTheme(): void {
  if (mediaListenerInstalled) return
  mediaQuery = window.matchMedia("(prefers-color-scheme: dark)")
  mediaQuery.addEventListener("change", () => {
    if (activeTheme === "system") applyTheme("system")
  })
  mediaListenerInstalled = true
}

/** Applies the saved theme and returns it; uses "system" when none is saved or it cannot be read. */
export async function loadAndApplyTheme(): Promise<AppTheme> {
  try {
    const savedTheme = await loadTheme()
    const theme = savedTheme ?? "system"
    applyTheme(theme)
    return theme
  } catch {
    applyTheme("system")
    return "system"
  }
}
