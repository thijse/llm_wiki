/**
 * Shared window state (a zustand store) for the runs of Activities, such as ingest or plugin runs, in all projects.
 * Old finished runs are trimmed; it also remembers when the user last looked at the Activity page.
 */
import { create } from "zustand"
import { applyRunOp, sameProject, trimRuns, type RunOp, type RunRecord } from "@/lib/runs"

interface RunStoreState {
  /** The runs the window knows about, for any project. */
  runs: RunRecord[]
  /** When the Activity page was last looked at; newer problems count on its side bar icon. */
  seenAt: number
  markSeen: () => void
  upsert: (run: RunRecord) => void
  apply: (op: RunOp) => void
  /** Replaces the runs of one project, for example after it was opened. */
  setProjectRuns: (projectPath: string, runs: RunRecord[]) => void
}

export const useRunStore = create<RunStoreState>((set) => ({
  runs: [],
  seenAt: 0,
  markSeen: () => set({ seenAt: Date.now() }),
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
