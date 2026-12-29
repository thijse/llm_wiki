/**
 * The worker's calls to start and stop the clip watcher, which picks up pages saved with the
 * browser clipper so they can be added to the wiki.
 */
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
