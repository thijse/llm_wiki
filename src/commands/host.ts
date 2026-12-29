/**
 * The platform the app code runs on: the Tauri webview today, the background worker later.
 * Code outside src/commands reaches the platform only through this module.
 */

export type Unlisten = () => void

export interface HostEvent<T> {
  payload: T
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  save(): Promise<void>
}

export interface Host {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>
  listen<T>(event: string, handler: (event: HostEvent<T>) => void): Promise<Unlisten>
  /** An app-wide settings store such as `app-state.json`. */
  loadStore(name: string): Promise<KeyValueStore>
  /** The `fetch` to use for user-configured endpoints (model, embedding and search providers). */
  httpFetch(): Promise<typeof globalThis.fetch>
}

// One platform per process: kept on globalThis so a fresh copy of this module (vi.resetModules) sees it too.
declare global {
  var __llmWikiPlatformHost: Host | undefined
}

/** Installs the platform for this process; called once at start-up by the window or the worker. */
export function setHost(next: Host): void {
  globalThis.__llmWikiPlatformHost = next
}

/** Returns the installed platform, and throws when `setHost` has not been called yet. */
export function host(): Host {
  const current = globalThis.__llmWikiPlatformHost
  if (!current) {
    throw new Error("No platform host installed: call setHost() at start-up before using src/commands")
  }
  return current
}

/** Calls a named command on the platform (a Tauri command in the window) and returns its result. */
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return host().invoke<T>(command, args)
}

/** Subscribes to a platform event; the returned function ends the subscription. */
export async function listen<T>(event: string, handler: (event: HostEvent<T>) => void): Promise<Unlisten> {
  return host().listen<T>(event, handler)
}

/** Opens an app-wide settings store by file name, such as `app-state.json`. */
export async function loadStore(name: string): Promise<KeyValueStore> {
  return host().loadStore(name)
}
