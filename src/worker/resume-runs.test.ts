import { describe, expect, it, vi } from "vitest"
import { markInterrupted, runsToResume, type RunRecord } from "@/lib/runs"
import { createRunResumer } from "./resume-runs"

function run(id: string, extra: Partial<RunRecord> = {}): RunRecord {
  return { id, activity: "plugin:sync", projectPath: "C:/W", state: "running", startedAt: 1, log: [], ...extra }
}

const resume = { pluginId: "sync", command: "run", input: { folder: "Inbox" }, idempotencyKey: "k" }

describe("resuming interrupted runs", () => {
  it("picks only interrupted runs that can resume, were not a resume, and were not resumed yet", () => {
    const saved = markInterrupted(
      [
        run("a", { resume }),
        run("b"),
        run("c", { resume, resumedFrom: "old" }),
        run("d", { resume }),
        run("e", { resume, state: "done" }),
      ],
      9,
    )
    saved.push(run("d2", { state: "done", resumedFrom: "d" }))
    expect(runsToResume(saved).map((r) => r.id)).toEqual(["a"])
  })

  it("starts each such run once, with its input and key, and checks a project only once", async () => {
    const started: unknown[] = []
    const resumer = createRunResumer({
      listRuns: async () => markInterrupted([run("a", { resume }), run("b")], 9),
      run: async (options) => {
        started.push(options)
        return { runId: "new", state: "done" }
      },
    })
    await expect(resumer.resumeInterrupted("C:/W")).resolves.toEqual(["a"])
    await expect(resumer.resumeInterrupted("c:/w/")).resolves.toEqual([])
    expect(started).toEqual([
      {
        pluginId: "sync",
        projectPath: "C:/W",
        command: "run",
        trigger: "resume",
        input: { folder: "Inbox" },
        idempotencyKey: "k",
        resumedFrom: "a",
      },
    ])
  })

  it("logs a resume that fails to start instead of throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const resumer = createRunResumer({
      listRuns: async () => markInterrupted([run("a", { resume })], 9),
      run: async () => Promise.reject(new Error("plugin was removed")),
    })
    await expect(resumer.resumeInterrupted("C:/W")).resolves.toEqual(["a"])
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    warn.mockRestore()
  })
})
