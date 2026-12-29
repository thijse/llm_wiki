import { afterEach, describe, expect, it, vi } from "vitest"
import { applyRunOp, createRunStops, markInterrupted, MAX_FINISHED_RUNS, MAX_LOG_LINES, parseRuns, runsPortFrom, type RunRecord } from "@/lib/runs"
import { createRunLedger } from "@/lib/run-ledger"

const P = "C:/Wiki/P"

function start(id: string, at: number, activity = "lint", projectPath = P) {
  return { kind: "start" as const, run: { id, activity, projectPath, at, trigger: "manual" } }
}

describe("applyRunOp", () => {
  it("starts, updates (merging numbers), logs and finishes a run", () => {
    let runs: RunRecord[] = []
    runs = applyRunOp(runs, start("a", 1)).runs
    runs = applyRunOp(runs, { kind: "update", id: "a", update: { step: "Checking", progress: { done: 1, total: 4 }, stats: { pages: 1 } } }).runs
    runs = applyRunOp(runs, { kind: "update", id: "a", update: { stats: { warnings: 2 } } }).runs
    runs = applyRunOp(runs, { kind: "log", id: "a", line: { at: 2, text: "Found", refs: [{ kind: "page", path: "wiki/a.md" }] } }).runs
    const finished = applyRunOp(runs, { kind: "finish", id: "a", finish: { state: "done", at: 3 } })
    expect(finished.changed).toMatchObject({
      state: "done",
      startedAt: 1,
      endedAt: 3,
      step: "Checking",
      stats: { pages: 1, warnings: 2 },
      log: [{ text: "Found" }],
    })
  })

  it("ignores unknown runs, a second start with the same id, and a second finish", () => {
    const runs = applyRunOp([], start("a", 1)).runs
    expect(applyRunOp(runs, start("a", 5)).changed).toBeNull()
    expect(applyRunOp(runs, { kind: "log", id: "x", line: { at: 1, text: "?" } }).changed).toBeNull()
    const done = applyRunOp(runs, { kind: "finish", id: "a", finish: { state: "done", at: 2 } }).runs
    expect(applyRunOp(done, { kind: "finish", id: "a", finish: { state: "failed", at: 3 } }).changed).toBeNull()
  })

  it("keeps the last log lines and the newest finished runs per activity and project", () => {
    let runs = applyRunOp([], start("a", 1)).runs
    for (let i = 0; i < MAX_LOG_LINES + 5; i++) runs = applyRunOp(runs, { kind: "log", id: "a", line: { at: i, text: `line ${i}` } }).runs
    expect(runs[0].log).toHaveLength(MAX_LOG_LINES)
    expect(runs[0].log[0].text).toBe("line 5")

    runs = []
    for (let i = 0; i < MAX_FINISHED_RUNS + 3; i++) {
      runs = applyRunOp(runs, start(`r${i}`, 10 + i)).runs
      runs = applyRunOp(runs, { kind: "finish", id: `r${i}`, finish: { state: "done", at: 10 + i } }).runs
    }
    runs = applyRunOp(runs, start("other", 1, "ingest")).runs
    runs = applyRunOp(runs, { kind: "finish", id: "other", finish: { state: "done", at: 2 } }).runs
    expect(runs.filter((r) => r.activity === "lint")).toHaveLength(MAX_FINISHED_RUNS)
    expect(runs.some((r) => r.id === "r0")).toBe(false)
    expect(runs.some((r) => r.id === "other")).toBe(true)
  })

  it("marks saved running runs as interrupted and drops entries that are not runs", () => {
    const runs = applyRunOp([], start("a", 1)).runs
    expect(markInterrupted(runs, 9)[0]).toMatchObject({ state: "interrupted", endedAt: 9 })
    expect(parseRuns([...runs, { id: 1 }, null, "x"])).toHaveLength(1)
    expect(parseRuns({})).toEqual([])
  })
})

describe("runsPortFrom and run stops", () => {
  it("marks a run stoppable, stops it through its process, and forgets the stop when it finishes", () => {
    let runs: RunRecord[] = []
    const stops = createRunStops()
    const port = runsPortFrom((op) => {
      runs = applyRunOp(runs, op).runs
    }, stops)
    const id = port.start({ activity: "ingest", projectPath: P })
    let stopped = 0
    port.onStop(id, () => stopped++)
    expect(runs[0].stoppable).toBe(true)
    expect(stops.stop(id)).toBe(true)
    expect(stopped).toBe(1)
    port.finish(id, { state: "stopped" })
    expect(runs[0]).toMatchObject({ state: "stopped", stoppable: undefined })
    expect(stops.stop(id)).toBe(false)
  })

  it("never marks an interrupted run as stoppable", () => {
    const runs = [{ id: "a", activity: "lint", projectPath: P, state: "running" as const, startedAt: 1, stoppable: true, log: [] }]
    expect(markInterrupted(runs, 2)[0].stoppable).toBeUndefined()
  })
})

describe("createRunLedger", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(saved: unknown = null) {
    const files = new Map<string, RunRecord[]>()
    const changes: RunRecord[] = []
    const ledger = createRunLedger({
      load: async () => saved,
      save: async (projectPath, runs) => {
        files.set(projectPath, runs)
      },
      onChange: (run) => changes.push(run),
      now: () => 100,
    })
    return { ledger, files, changes }
  }

  it("logs a failed save and saves again on the next change", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const saves: string[][] = []
    let fail = true
    const ledger = createRunLedger({
      load: async () => null,
      save: async (_projectPath, runs) => {
        if (fail) throw new Error("disk full")
        saves.push(runs.map((r) => r.id))
      },
      onChange: () => undefined,
      now: () => 100,
    })
    ledger.apply(start("a", 1))
    await ledger.flush()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Failed to save the runs"), expect.objectContaining({ message: "disk full" }))

    fail = false
    ledger.apply({ kind: "finish", id: "a", finish: { state: "done", at: 2 } })
    await ledger.flush()
    expect(saves).toEqual([["a"]])
    warn.mockRestore()
  })

  it("reports start and finish at once, and other changes at most every 300 ms", async () => {
    vi.useFakeTimers()
    const { ledger, changes } = setup()
    ledger.apply(start("a", 1))
    expect(changes).toHaveLength(1)
    for (let i = 0; i < 5; i++) ledger.apply({ kind: "update", id: "a", update: { progress: { done: i } } })
    expect(changes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(300)
    expect(changes).toHaveLength(2)
    expect(changes[1].progress).toEqual({ done: 4 })
    ledger.apply({ kind: "finish", id: "a", finish: { state: "done", at: 2 } })
    expect(changes[2].state).toBe("done")
  })

  it("keeps the saved history when a new run starts, and marks leftover running runs as interrupted", async () => {
    const saved: RunRecord[] = [
      { id: "old", activity: "lint", projectPath: P, state: "done", startedAt: 1, endedAt: 2, log: [] },
      { id: "crashed", activity: "ingest", projectPath: P, state: "running", startedAt: 3, log: [] },
    ]
    const { ledger, files, changes } = setup(saved)
    ledger.apply(start("new", 50))
    await ledger.flush()
    expect(files.get(P)?.map((r) => [r.id, r.state])).toEqual([
      ["old", "done"],
      ["crashed", "interrupted"],
      ["new", "running"],
    ])
    expect(changes.some((r) => r.id === "crashed" && r.state === "interrupted")).toBe(true)
    expect((await ledger.list("c:/wiki/p")).map((r) => r.id)).toEqual(["old", "crashed", "new"])
  })
})
