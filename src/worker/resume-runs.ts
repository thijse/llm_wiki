/**
 * Starts interrupted plugin runs once more when their project opens (section 11.2 of the design).
 * Only commands marked `resumable` in the manifest are started again; they continue from the
 * progress they saved with `ctx.state`. A resumed run that is interrupted too is not started a
 * third time, so a run that crashes the worker cannot cause a crash loop.
 */
import { pathKey, runsToResume, type RunRecord } from "@/lib/runs"
import type { PluginRunOptions, PluginRunResult } from "./plugin-runner"

export interface ResumeDeps {
  listRuns(projectPath: string): Promise<RunRecord[]>
  run(options: PluginRunOptions): Promise<PluginRunResult>
}

/** Creates the resumer, which remembers which projects it already checked since the worker started. */
export function createRunResumer(deps: ResumeDeps) {
  const checked = new Set<string>()
  return {
    /** Checks a project once per worker start; returns the ids of the runs it started again. */
    async resumeInterrupted(projectPath: string): Promise<string[]> {
      const key = pathKey(projectPath)
      if (checked.has(key)) return []
      checked.add(key)
      const toResume = runsToResume(await deps.listRuns(projectPath))
      for (const old of toResume) {
        const resume = old.resume!
        deps
          .run({
            pluginId: resume.pluginId,
            projectPath,
            command: resume.command,
            trigger: "resume",
            input: resume.input,
            idempotencyKey: resume.idempotencyKey,
            resumedFrom: old.id,
          })
          .catch((err: unknown) => console.warn(`[runs] Could not resume run ${old.id} of ${resume.pluginId}:`, err))
      }
      return toResume.map((run) => run.id)
    },
  }
}
