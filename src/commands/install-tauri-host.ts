import { setHost } from "./host"
import { tauriHost } from "./tauri-host"

// Imported first by main.tsx, so every module evaluated after it can use src/commands.
setHost(tauriHost)
