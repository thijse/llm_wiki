import { scanAndImport, startScheduledImport, stopScheduledImport } from "@/lib/scheduled-import"
import type { RpcPeer } from "@/rpc/peer"
import { RpcError } from "@/rpc/peer"
import { isRecord, projectParam, recordParam, stringParam } from "@/rpc/params"
import type { ScheduledImportConfig } from "@/stores/wiki-store"

/** JSON-RPC "invalid params". */
const INVALID_PARAMS = -32602

function configParam(params: unknown): ScheduledImportConfig {
  const config = recordParam(params, "config")
  if (
    typeof config.enabled !== "boolean" ||
    typeof config.path !== "string" ||
    typeof config.interval !== "number" ||
    !(config.lastScan === null || typeof config.lastScan === "number")
  ) {
    throw new RpcError(INVALID_PARAMS, 'Parameter "config" needs enabled, path, interval and lastScan')
  }
  return { enabled: config.enabled, path: config.path, interval: config.interval, lastScan: config.lastScan }
}

/** The watched folder runs in the worker while it is on: its timer, and scans started from the window. */
export function registerScheduledImportService(peer: RpcPeer): void {
  peer.handle("scheduledImport.start", (params) => {
    startScheduledImport(projectParam(params), configParam(params))
    return { ok: true }
  })
  peer.handle("scheduledImport.stop", () => {
    stopScheduledImport()
    return { ok: true }
  })
  peer.handle("scheduledImport.scan", (params) =>
    scanAndImport(projectParam(params), stringParam(params, "importPath"), {
      confirmRemovals: isRecord(params) && params.confirmRemovals === true,
    }),
  )
}
