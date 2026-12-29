/**
 * The worker's calls that start, stop and rerun the watching of project folders for changed
 * source files, for the open project or for all projects.
 */
import {
  checkSourcesNow,
  rescanProjectFileSync,
  startAllProjectFileSync,
  startProjectFileSync,
  stopAllProjectFileSync,
  stopProjectFileSync,
} from "@/lib/project-file-sync"
import { settings } from "@/ports"
import type { RpcPeer } from "@/rpc/peer"
import { projectParam } from "@/rpc/params"

/**
 * Change detection runs in the worker while it is on: the file watcher's events and the rescans.
 * The watch settings come from the window's settings, which the window sends before each call.
 */
export function registerFileSyncService(peer: RpcPeer): void {
  peer.handle("fileSync.start", async (params) => {
    await startProjectFileSync(projectParam(params), settings().sourceWatchConfig)
    return { ok: true }
  })
  peer.handle("fileSync.stop", async () => {
    await stopProjectFileSync()
    return { ok: true }
  })
  peer.handle("fileSync.startAll", (params) => {
    startAllProjectFileSync(projectParam(params))
    return { ok: true }
  })
  peer.handle("fileSync.stopAll", () => {
    stopAllProjectFileSync()
    return { ok: true }
  })
  peer.handle("fileSync.rescan", (params) => rescanProjectFileSync(projectParam(params), settings().sourceWatchConfig))
  peer.handle("fileSync.check", async (params) => {
    await checkSourcesNow(projectParam(params))
    return { ok: true }
  })
}
