/**
 * The platform host for the background worker. Shared code calls the same host functions as in
 * the app window, and here they are sent to the Rust core as JSON-RPC messages instead of Tauri
 * calls. The settings store can only be read from the worker.
 */
import type { Host, HostEvent, KeyValueStore, Unlisten } from "@/commands/host"
import type { RpcPeer } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"

/**
 * The worker's platform: Tauri commands become `host.invoke` requests to the Rust core, which runs
 * the same command functions; events the Rust core forwards arrive as `host.event` notifications.
 */
export function createRpcHost(peer: RpcPeer): Host {
  const listeners = new Map<string, Set<(event: HostEvent<unknown>) => void>>()
  peer.onNotification("host.event", (params) => {
    const event = stringParam(params, "event")
    const payload = isRecord(params) ? params.payload : undefined
    for (const handler of listeners.get(event) ?? []) handler({ payload })
  })

  return {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      return peer.request<T>("host.invoke", { command, args: args ?? {} })
    },
    async listen<T>(event: string, handler: (event: HostEvent<T>) => void): Promise<Unlisten> {
      const set = listeners.get(event) ?? new Set()
      const untyped = handler as (event: HostEvent<unknown>) => void
      // The Rust core forwards an app event only after it was asked to, once per event name.
      if (set.size === 0) peer.notify("host.listen", { event })
      set.add(untyped)
      listeners.set(event, set)
      return () => {
        if (!set.delete(untyped) || set.size > 0) return
        listeners.delete(event)
        peer.notify("host.unlisten", { event })
      }
    },
    async loadStore(name: string): Promise<KeyValueStore> {
      return readOnlyStore(peer, name)
    },
    async httpFetch(): Promise<typeof globalThis.fetch> {
      return globalThis.fetch.bind(globalThis)
    },
  }
}

/** Settings are written by the app window only (rule R8); the worker reads them from the Rust core's copy. */
function readOnlyStore(peer: RpcPeer, name: string): KeyValueStore {
  const refuse = (): Promise<never> =>
    Promise.reject(new Error(`The background worker can't change the settings store "${name}"`))
  return {
    get: <T>(key: string) => peer.request<T | undefined>("host.invoke", { command: "store_get", args: { name, key } }),
    set: refuse,
    delete: refuse,
    save: refuse,
  }
}
