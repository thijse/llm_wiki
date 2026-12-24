import { beforeAll, beforeEach } from "vitest"
import { setHost, type Host, type HostEvent, type KeyValueStore, type Unlisten } from "@/commands/host"

type CoreModule = typeof import("@tauri-apps/api/core")
type EventModule = typeof import("@tauri-apps/api/event")
type StoreModule = typeof import("@tauri-apps/plugin-store")

let core: CoreModule | undefined
let event: EventModule | undefined
let store: StoreModule | undefined

// Hooks run after the test file registered its vi.mock calls, so these are the mocked modules.
async function loadTauriModules(): Promise<void> {
  core = await import("@tauri-apps/api/core")
  event = await import("@tauri-apps/api/event")
  store = await import("@tauri-apps/plugin-store")
}
beforeAll(loadTauriModules)
beforeEach(loadTauriModules)

const testHost: Host = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (core) return core.invoke<T>(command, args)
    return import("@tauri-apps/api/core").then((m) => m.invoke<T>(command, args))
  },
  listen<T>(name: string, handler: (event: HostEvent<T>) => void): Promise<Unlisten> {
    if (event) return event.listen<T>(name, handler)
    return import("@tauri-apps/api/event").then((m) => m.listen<T>(name, handler))
  },
  loadStore(name: string): Promise<KeyValueStore> {
    const options = { autoSave: true, defaults: {} }
    if (store) return store.load(name, options)
    return import("@tauri-apps/plugin-store").then((m) => m.load(name, options))
  },
  async httpFetch(): Promise<typeof globalThis.fetch> {
    return globalThis.fetch.bind(globalThis)
  },
}

setHost(testHost)
