import { loadRunsFile, saveRunsFile } from "@/lib/persist"
import { createRunLedger, type RunLedger } from "@/lib/run-ledger"
import type { RunOp, RunStops } from "@/lib/runs"
import type { RpcPeer } from "@/rpc/peer"
import { RpcError } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"
import type { Publish } from "./ports"

/** JSON-RPC "invalid params". */
const INVALID_PARAMS = -32602
const KINDS = new Set(["start", "update", "log", "finish"])

/** The worker owns the run record while it is on; changes are published as `runs.changed`. */
export function createWorkerRunLedger(publish: Publish): RunLedger {
  return createRunLedger({
    load: loadRunsFile,
    save: saveRunsFile,
    onChange: (run) => publish("runs.changed", { run }),
  })
}

function parseRunOps(value: unknown): RunOp[] {
  if (!Array.isArray(value)) throw new RpcError(INVALID_PARAMS, 'Parameter "ops" must be an array')
  return value.map((op, index) => {
    if (!isRecord(op) || typeof op.kind !== "string" || !KINDS.has(op.kind)) {
      throw new RpcError(INVALID_PARAMS, `Run operation ${index}: unknown kind`)
    }
    const valid = op.kind === "start" ? isRecord(op.run) && typeof op.run.id === "string" : typeof op.id === "string"
    if (!valid) throw new RpcError(INVALID_PARAMS, `Run operation ${index}: missing run id`)
    return op as unknown as RunOp
  })
}

export function registerRunService(peer: RpcPeer, ledger: RunLedger, stops: RunStops): void {
  peer.handle("runs.apply", (params) => {
    for (const op of parseRunOps(isRecord(params) ? params.ops : undefined)) ledger.apply(op)
    return { ok: true }
  })
  peer.handle("runs.list", (params) => ledger.list(stringParam(params, "projectPath")))
  peer.handle("runs.stop", (params) => stops.stop(stringParam(params, "id")))
}
