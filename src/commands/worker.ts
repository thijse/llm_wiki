import { invoke, listen, type Unlisten } from "./host"

export type WorkerState = "disabled" | "starting" | "ready" | "restarting" | "failed" | "stopped"

export interface WorkerStatus {
  enabled: boolean
  state: WorkerState
  /** Increases each time a worker process becomes ready. */
  generation: number
  lastError: string | null
  workerVersion: string | null
  nodeVersion: string | null
  /** While the supervisor waits to start the worker again: when (milliseconds since 1970). */
  nextRetryAtMs?: number | null
}

export interface WorkerEvent {
  id: number
  topic: string
  payload: unknown
}

export interface WorkerEventsSince {
  events: WorkerEvent[]
  /** Events after the requested id were dropped: resync fully. */
  reset: boolean
}

export function workerStatus(): Promise<WorkerStatus> {
  return invoke<WorkerStatus>("worker_status")
}

export function workerCall<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  return invoke<T>("worker_call", { method, params, timeoutMs })
}

export function workerNotify(method: string, params?: unknown): Promise<void> {
  return invoke<void>("worker_notify", { method, params })
}

export function workerEventsSince(after: number): Promise<WorkerEventsSince> {
  return invoke<WorkerEventsSince>("worker_events_since", { after })
}

export function workerRestart(): Promise<void> {
  return invoke<void>("worker_restart")
}

export function onWorkerEvent(handler: (event: WorkerEvent) => void): Promise<Unlisten> {
  return listen<WorkerEvent>("worker://event", ({ payload }) => handler(payload))
}

export function onWorkerStatus(handler: (status: WorkerStatus) => void): Promise<Unlisten> {
  return listen<WorkerStatus>("worker://status", ({ payload }) => handler(payload))
}
