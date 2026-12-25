import { describe, expect, it } from "vitest"
import { RpcPeer } from "@/rpc/peer"
import { createRpcHost } from "./rpc-host"

function setup() {
  const sent: { method?: string; params?: unknown }[] = []
  const peer = new RpcPeer({ send: (line) => sent.push(JSON.parse(line) as { method?: string; params?: unknown }) })
  const host = createRpcHost(peer)
  const notifications = () => sent.filter((m) => m.method === "host.listen" || m.method === "host.unlisten")
  const deliver = (event: string, payload: unknown) =>
    peer.receive(JSON.stringify({ jsonrpc: "2.0", method: "host.event", params: { event, payload } }))
  return { host, notifications, deliver }
}

describe("worker host events", () => {
  it("asks the Rust core to forward an event once, and stops when the last listener goes", async () => {
    const { host, notifications } = setup()
    const stopA = await host.listen("file-sync://changed", () => {})
    const stopB = await host.listen("file-sync://changed", () => {})
    expect(notifications()).toEqual([{ jsonrpc: "2.0", method: "host.listen", params: { event: "file-sync://changed" } }])

    stopA()
    stopA()
    expect(notifications()).toHaveLength(1)
    stopB()
    expect(notifications().map((m) => m.method)).toEqual(["host.listen", "host.unlisten"])

    await host.listen("file-sync://changed", () => {})
    expect(notifications().map((m) => m.method)).toEqual(["host.listen", "host.unlisten", "host.listen"])
  })

  it("hands forwarded events to the listeners of that event only", async () => {
    const { host, deliver } = setup()
    const changed: unknown[] = []
    const other: unknown[] = []
    const stop = await host.listen("file-sync://changed", (e) => changed.push(e.payload))
    await host.listen("claude-cli:1", (e) => other.push(e.payload))

    deliver("file-sync://changed", { projectId: "p", tasks: [] })
    expect(changed).toEqual([{ projectId: "p", tasks: [] }])
    expect(other).toEqual([])

    stop()
    deliver("file-sync://changed", { projectId: "p", tasks: [] })
    expect(changed).toHaveLength(1)
  })
})
