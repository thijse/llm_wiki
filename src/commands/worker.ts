/**
 * Window-side calls to the background worker, the Node process that runs long jobs such as ingest
 * and plugins. The Rust core starts and watches the worker; these calls go through the Rust core.
 */
import { invoke, listen, type Unlisten } from "./host"

export type WorkerState = "starting" | "ready" | "restarting" | "failed" | "stopped"

export interface WorkerStatus {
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

/** Returns the worker's current state, version and last error (Rust command `worker_status`). */
export function workerStatus(): Promise<WorkerStatus> {
  return invoke<WorkerStatus>("worker_status")
}

/** Calls a method in the worker and waits for its answer; the Rust core uses a default time limit when none is given. */
export function workerCall<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  return invoke<T>("worker_call", { method, params, timeoutMs })
}

/** Sends a message to the worker without waiting for an answer (Rust command `worker_notify`). */
export function workerNotify(method: string, params?: unknown): Promise<void> {
  return invoke<void>("worker_notify", { method, params })
}

/** Returns the worker events after the given id, so the window can catch up on events it missed. */
export function workerEventsSince(after: number): Promise<WorkerEventsSince> {
  return invoke<WorkerEventsSince>("worker_events_since", { after })
}

/** Asks the Rust core to stop the worker process and start it again (Rust command `worker_restart`). */
export function workerRestart(): Promise<void> {
  return invoke<void>("worker_restart")
}

/** Calls the handler for each event the worker publishes; the returned function stops listening. */
export function onWorkerEvent(handler: (event: WorkerEvent) => void): Promise<Unlisten> {
  return listen<WorkerEvent>("worker://event", ({ payload }) => handler(payload))
}

/** Calls the handler each time the worker's state changes; the returned function stops listening. */
export function onWorkerStatus(handler: (status: WorkerStatus) => void): Promise<Unlisten> {
  return listen<WorkerStatus>("worker://status", ({ payload }) => handler(payload))
}
