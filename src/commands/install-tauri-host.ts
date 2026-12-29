/**
 * Installs the Tauri platform for the app window as soon as this file is imported.
 * It has no exports: importing it is the whole effect.
 */
import { setHost } from "./host"
import { tauriHost } from "./tauri-host"

// Imported first by main.tsx, so every module evaluated after it can use src/commands.
setHost(tauriHost)
