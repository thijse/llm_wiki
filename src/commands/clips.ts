import { invoke } from "./host"

export interface PendingClip {
  projectPath: string
  filePath: string
}

/** Clips the browser extension saved since the last call; each clip is handed out once. */
export function takePendingClips(): Promise<PendingClip[]> {
  return invoke<PendingClip[]>("take_pending_clips")
}
