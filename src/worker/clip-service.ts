import { startClipWatcher, stopClipWatcher } from "@/lib/clip-watcher"
import type { RpcPeer } from "@/rpc/peer"

/** Clip pickup runs in the worker while it is on; the window starts it (tests never do). */
export function registerClipService(peer: RpcPeer): void {
  peer.handle("clips.start", () => {
    startClipWatcher()
    return { ok: true }
  })
  peer.handle("clips.stop", () => {
    stopClipWatcher()
    return { ok: true }
  })
}
