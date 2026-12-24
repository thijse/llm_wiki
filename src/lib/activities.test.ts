import { describe, expect, it } from "vitest"
import {
  attentionCount,
  formatDuration,
  otherProjectRuns,
  progressShare,
  projectLabel,
  resolveRefPath,
  summarizeActivity,
} from "@/lib/activities"
import type { RunRecord } from "@/lib/runs"

const P = "C:/Wiki/P"

function run(id: string, startedAt: number, extra: Partial<RunRecord> = {}): RunRecord {
  return { id, activity: "lint", projectPath: P, state: "done", startedAt, endedAt: startedAt + 1, log: [], ...extra }
}

describe("summarizeActivity", () => {
  it("picks the newest run, the running one, and earlier runs of this project and activity", () => {
    const runs = [
      run("old", 1),
      run("now", 5, { state: "running", endedAt: undefined }),
      run("mid", 3),
      run("other-project", 9, { projectPath: "D:/Other" }),
      run("other-activity", 9, { activity: "ingest" }),
    ]
    const summary = summarizeActivity(runs, "lint", "c:/wiki/p")
    expect(summary.latest?.id).toBe("now")
    expect(summary.running?.id).toBe("now")
    expect(summary.earlier.map((r) => r.id)).toEqual(["mid", "old"])
    expect(summary.attention).toBeUndefined()
  })

  it("asks for attention after a failure, an interruption, or a run that needs the user", () => {
    expect(summarizeActivity([run("a", 1, { state: "failed" })], "lint", P).attention).toBe("failed")
    expect(summarizeActivity([run("a", 1, { state: "interrupted" })], "lint", P).attention).toBe("interrupted")
    expect(summarizeActivity([run("a", 1, { needsAttention: "Confirm" })], "lint", P).attention).toBe("needs-you")
    expect(summarizeActivity([run("a", 1, { state: "failed" }), run("b", 2)], "lint", P).attention).toBeUndefined()
  })
})

describe("attentionCount", () => {
  it("counts activities whose newest run needs a look and finished after the page was last seen", () => {
    const runs = [run("a", 10, { state: "failed" }), run("b", 10, { activity: "ingest", state: "interrupted" })]
    expect(attentionCount(runs, P, 0)).toBe(2)
    expect(attentionCount(runs, P, 100)).toBe(0)
  })
})

describe("helpers", () => {
  it("lists running runs of other projects only", () => {
    const runs = [run("a", 1, { state: "running" }), run("b", 1, { state: "running", projectPath: "D:/Other" }), run("c", 1, { projectPath: "D:/Other" })]
    expect(otherProjectRuns(runs, P).map((r) => r.id)).toEqual(["b"])
  })

  it("gives a share only when the total is known", () => {
    expect(progressShare({ done: 1, total: 4 })).toBe(0.25)
    expect(progressShare({ done: 3 })).toBeNull()
    expect(progressShare({ done: 9, total: 4 })).toBe(1)
  })

  it("formats durations, project labels and link paths", () => {
    expect(formatDuration(45_000)).toBe("45 s")
    expect(formatDuration(180_000)).toBe("3 min")
    expect(formatDuration(65 * 60_000)).toBe("1 h 5 min")
    expect(projectLabel("C:\\Data\\My Wiki\\")).toBe("My Wiki")
    expect(resolveRefPath("C:/Wiki/P/", "wiki/a.md")).toBe("C:/Wiki/P/wiki/a.md")
    expect(resolveRefPath("C:/Wiki/P", "C:/Wiki/P/raw/sources/x.pdf")).toBe("C:/Wiki/P/raw/sources/x.pdf")
  })
})
