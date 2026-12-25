import { describe, expect, it } from "vitest"
import { createOutbox } from "@/lib/worker-outbox"

describe("createOutbox", () => {
  it("sends at once while the worker answers", async () => {
    const sent: number[] = []
    const outbox = createOutbox(async (n: number) => {
      sent.push(n)
    })
    await outbox.push(1)
    await outbox.push(2)
    expect(sent).toEqual([1, 2])
    expect(outbox.size()).toBe(0)
  })

  it("keeps changes while the worker is down and sends them in order when it is back", async () => {
    let up = false
    const sent: number[] = []
    const outbox = createOutbox(async (n: number) => {
      if (!up) throw new Error("worker down")
      sent.push(n)
    })
    await outbox.push(1)
    await outbox.push(2)
    expect(outbox.size()).toBe(2)
    expect(sent).toEqual([])

    await expect(outbox.flush()).rejects.toThrow("worker down")
    expect(outbox.size()).toBe(2)

    up = true
    await outbox.flush()
    expect(sent).toEqual([1, 2])
    expect(outbox.size()).toBe(0)
  })
})
