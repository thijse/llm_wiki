/**
 * The worker's calls for the watched import folder, a folder that is scanned on a timer so new
 * files in it are imported into the wiki. The window starts and stops the timer and can ask for a
 * scan right away.
 */
import { scanAndImport, startScheduledImport, stopScheduledImport } from "@/lib/scheduled-import"
import { normalizeSourceFileFilters } from "@/lib/source-watch-config"
import type { RpcPeer } from "@/rpc/peer"
import { RpcError } from "@/rpc/peer"
import { isRecord, projectParam, recordParam, stringParam } from "@/rpc/params"
import type { ScheduledImportConfig, SourceFileFilters } from "@/stores/wiki-store"

/** JSON-RPC "invalid params". */
const INVALID_PARAMS = -32602

/** Reads and checks the watched folder settings from the call; throws an "invalid params" error when a field is wrong. */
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
  const filters = filtersParam(config)
  return {
    enabled: config.enabled,
    path: config.path,
    interval: config.interval,
    lastScan: config.lastScan,
    ...(filters ? { filters } : {}),
  }
}

/** Reads the optional file filters, which decide which files are imported; returns undefined when none were sent. */
function filtersParam(params: unknown): SourceFileFilters | undefined {
  return isRecord(params) && isRecord(params.filters) ? normalizeSourceFileFilters(params.filters) : undefined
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
      filters: filtersParam(params),
    }),
  )
}
