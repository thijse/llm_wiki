import { create } from "zustand"
import { applyRunOp, sameProject, trimRuns, type RunOp, type RunRecord } from "@/lib/runs"

interface RunStoreState {
  /** The runs the window knows about, for any project. */
  runs: RunRecord[]
  upsert: (run: RunRecord) => void
  apply: (op: RunOp) => void
  /** Replaces the runs of one project, for example after it was opened. */
  setProjectRuns: (projectPath: string, runs: RunRecord[]) => void
}

export const useRunStore = create<RunStoreState>((set) => ({
  runs: [],
  upsert: (run) =>
    set((state) => {
      const index = state.runs.findIndex((r) => r.id === run.id)
      if (index < 0) return { runs: trimRuns([...state.runs, run]) }
      const runs = [...state.runs]
      runs[index] = run
      return { runs: run.state === "running" ? runs : trimRuns(runs) }
    }),
  apply: (op) =>
    set((state) => {
      const result = applyRunOp(state.runs, op)
      return result.changed ? { runs: result.runs } : state
    }),
  setProjectRuns: (projectPath, runs) =>
    set((state) => ({
      runs: trimRuns([...state.runs.filter((r) => !sameProject(r.projectPath, projectPath)), ...runs]),
    })),
}))
