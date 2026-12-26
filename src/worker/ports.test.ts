import { afterEach, describe, expect, it, vi } from "vitest"
import type { ResearchTask } from "@/stores/research-store"
import { createWorkerPorts } from "./ports"

function task(id: string): ResearchTask {
  return { id, topic: id, status: "queued", webResults: [], synthesis: "", savedPath: null, error: null, createdAt: 1 }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("worker research port", () => {
  it("sends status changes at once and streaming text at most every quarter second", () => {
    vi.useFakeTimers()
    const published: Array<{ topic: string; payload: unknown }> = []
    const worker = createWorkerPorts(
      (topic, payload) => published.push({ topic, payload }),
      { apply: async () => undefined, list: async () => [] },
      () => undefined,
    )
    worker.addResearchTasks([task("research-1")])
    const research = worker.ports.research

    research.update("research-1", { status: "synthesizing" })
    expect(published).toHaveLength(1)
    research.update("research-1", { synthesis: "Hel" })
    research.update("research-1", { synthesis: "Hello" })
    expect(published).toHaveLength(1)
    vi.advanceTimersByTime(250)
    expect(published).toHaveLength(2)
    expect(published[1].payload).toMatchObject({ task: { id: "research-1", status: "synthesizing", synthesis: "Hello" } })
    expect(research.tasks()[0].synthesis).toBe("Hello")

    worker.clearResearchTasks()
    expect(research.tasks()).toEqual([])
  })
})
