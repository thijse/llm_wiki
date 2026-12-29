/**
 * Collects the web pages that the browser extension clipped into a project while the window was busy.
 */
import { invoke } from "./host"

export interface PendingClip {
  projectPath: string
  filePath: string
}

/** Clips the browser extension saved since the last call; each clip is handed out once. */
export function takePendingClips(): Promise<PendingClip[]> {
  return invoke<PendingClip[]>("take_pending_clips")
}
