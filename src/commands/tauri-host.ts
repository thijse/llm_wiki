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
