import { describe, expect, it } from "vitest"
import { createLineSplitter } from "./lines"
import { RpcError, RpcErrorCode, RpcPeer } from "./peer"

/** Two peers wired to each other, delivering messages asynchronously like a pipe. */
function connectedPair() {
  const sentByA: string[] = []
  const sentByB: string[] = []
  const a: RpcPeer = new RpcPeer({ send: (line) => { sentByA.push(line); queueMicrotask(() => b.receive(line)) } })
  const b: RpcPeer = new RpcPeer({ send: (line) => { sentByB.push(line); queueMicrotask(() => a.receive(line)) } })
  return { a, b, sentByA, sentByB }
}

describe("createLineSplitter", () => {
  it("joins chunks into lines and strips CR", () => {
    const lines: string[] = []
    const push = createLineSplitter((line) => lines.push(line))
    push('{"a":')
    push('1}\r\n{"b"')
    push(':2}\n\n')
    expect(lines).toEqual(['{"a":1}', '{"b":2}', ""])
  })

  it("drops a line that is too long and keeps going", () => {
    const lines: string[] = []
    const oversize: number[] = []
    const push = createLineSplitter((line) => lines.push(line), { maxLength: 5, onOversize: (n) => oversize.push(n) })
    push("abc\n1234")
    push("5678\nok\n")
    expect(lines).toEqual(["abc", "ok"])
    expect(oversize).toEqual([8])
  })
})

describe("RpcPeer", () => {
  it("pairs requests with responses", async () => {
    const { a, b } = connectedPair()
    b.handle("add", (params) => {
      const { x, y } = params as { x: number; y: number }
      return x + y
    })
    await expect(a.request<number>("add", { x: 2, y: 3 })).resolves.toBe(5)
  })

  it("reports unknown methods and handler errors", async () => {
    const { a, b } = connectedPair()
    b.handle("fail", () => {
      throw new Error("boom")
    })
    await expect(a.request("nope")).rejects.toMatchObject({ code: RpcErrorCode.MethodNotFound })
    await expect(a.request("fail")).rejects.toMatchObject({ code: RpcErrorCode.ApplicationError, message: "boom" })
  })

  it("keeps the code of an RpcError thrown by a handler", async () => {
    const { a, b } = connectedPair()
    b.handle("conflict", () => {
      throw new RpcError(409, "changed meanwhile", { path: "a.md" })
    })
    await expect(a.request("conflict")).rejects.toMatchObject({ code: 409, data: { path: "a.md" } })
  })

  it("delivers notifications", async () => {
    const { a, b } = connectedPair()
    const received: unknown[] = []
    b.onNotification("event", (params) => received.push(params))
    a.notify("event", { topic: "x" })
    await new Promise((r) => setTimeout(r, 0))
    expect(received).toEqual([{ topic: "x" }])
  })

  it("cancels a running handler when the caller aborts", async () => {
    const { a, b } = connectedPair()
    let handlerSignal: AbortSignal | undefined
    b.handle("slow", (_params, { signal }) => {
      handlerSignal = signal
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve("stopped")))
    })
    const controller = new AbortController()
    const call = a.request("slow", undefined, { signal: controller.signal })
    await new Promise((r) => setTimeout(r, 0))
    controller.abort()
    await expect(call).rejects.toMatchObject({ name: "AbortError" })
    await new Promise((r) => setTimeout(r, 0))
    expect(handlerSignal?.aborted).toBe(true)
  })

  it("times out a request", async () => {
    const { a, b } = connectedPair()
    b.handle("never", () => new Promise(() => {}))
    await expect(a.request("never", undefined, { timeoutMs: 10 })).rejects.toMatchObject({ code: RpcErrorCode.RequestCancelled })
  })

  it("rejects in-flight and later requests after close", async () => {
    const { a, b } = connectedPair()
    b.handle("never", () => new Promise(() => {}))
    const call = a.request("never")
    a.close("worker exited")
    await expect(call).rejects.toThrow(/Channel closed: worker exited/)
    await expect(a.request("never")).rejects.toThrow(/Channel closed/)
  })

  it("answers unreadable input with a parse error", () => {
    const sent: string[] = []
    const errors: string[] = []
    const peer = new RpcPeer({ send: (line) => sent.push(line), onProtocolError: (m) => errors.push(m) })
    peer.receive("{not json")
    expect(JSON.parse(sent[0]!)).toMatchObject({ id: null, error: { code: RpcErrorCode.ParseError } })
    expect(errors).toHaveLength(1)
  })
})
