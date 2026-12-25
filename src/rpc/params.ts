import { RpcError } from "./peer"
import type { WikiProject } from "@/types/wiki"

/** JSON-RPC "invalid params". */
const INVALID_PARAMS = -32602

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The `args` array of a `{ args: [...] }` call; empty when absent. */
export function argsParam(params: unknown): unknown[] {
  if (!isRecord(params) || params.args === undefined) return []
  if (!Array.isArray(params.args)) throw new RpcError(INVALID_PARAMS, 'Parameter "args" must be an array')
  return params.args as unknown[]
}

export function stringParam(params: unknown, name: string): string {
  const value = isRecord(params) ? params[name] : undefined
  if (typeof value !== "string") throw new RpcError(INVALID_PARAMS, `Missing string parameter "${name}"`)
  return value
}

export function recordParam(params: unknown, name: string): Record<string, unknown> {
  const value = isRecord(params) ? params[name] : undefined
  if (!isRecord(value)) throw new RpcError(INVALID_PARAMS, `Missing object parameter "${name}"`)
  return value
}

/** A `{ project: { id, name, path } }` parameter. */
export function projectParam(params: unknown): WikiProject {
  const project = recordParam(params, "project")
  if (typeof project.id !== "string" || typeof project.path !== "string" || typeof project.name !== "string") {
    throw new RpcError(INVALID_PARAMS, 'Parameter "project" needs id, name and path')
  }
  return { id: project.id, name: project.name, path: project.path }
}
