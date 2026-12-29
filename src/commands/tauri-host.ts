/**
 * The platform implementation for the app window: it passes commands, events and settings stores
 * straight to the Tauri APIs. HTTP requests to model and search providers go through Tauri's HTTP
 * plugin instead of the browser's fetch.
 */
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { load } from "@tauri-apps/plugin-store"
import type { Host, HostEvent, KeyValueStore, Unlisten } from "./host"

export const tauriHost: Host = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return invoke<T>(command, args)
  },
  listen<T>(event: string, handler: (event: HostEvent<T>) => void): Promise<Unlisten> {
    return listen<T>(event, handler)
  },
  loadStore(name: string): Promise<KeyValueStore> {
    return load(name, { autoSave: true, defaults: {} })
  },
  async httpFetch(): Promise<typeof globalThis.fetch> {
    // Rust-backed fetch: many provider endpoints reject browser-origin (CORS) requests.
    const { fetch } = await import("@tauri-apps/plugin-http")
    return fetch
  },
}
