/**
 * The run record: one entry per piece of background work (an ingest, a scan, a lint pass), with its
 * state, progress, numbers and log. Pure functions, used by the app window and the worker alike.
 */

export type RunState = "running" | "done" | "failed" | "stopped" | "interrupted"

export interface RunRef {
  kind: "page" | "source"
  path: string
  label?: string
}

export interface RunLogLine {
  at: number
  text: string
  level?: "info" | "warn" | "error"
  refs?: RunRef[]
}

export interface RunProgress {
  done: number
  /** Absent while the total is unknown: show a moving bar, not a percentage. */
  total?: number
}

export interface RunRecord {
  id: string
  /** The kind of work, for example "ingest" or "lint"; see activities.ts. */
  activity: string
  projectPath: string
  state: RunState
  startedAt: number
  endedAt?: number
  /** Why it started: "manual", "timer", a source name, ... */
  trigger?: string
  /** One line about what the run is doing now, or found at the end. */
  step?: string
  progress?: RunProgress
  /** Counters by name, for example { pages: 4, reviews: 2 }. */
  stats?: Record<string, number>
  /** The run needs the user (for example removals held back for a confirmation). */
  needsAttention?: string
  /** The process running it can stop it (the Stop button). */
  stoppable?: boolean
  error?: string
  log: RunLogLine[]
  /** How to start the run again after an interruption; only set for runs that can resume. */
  resume?: RunResume
  /** Set on the run that the worker started again; it is not resumed a second time. */
  resumedFrom?: string
}

/** A plugin command to start again, with the input it had. */
export interface RunResume {
  pluginId: string
  command: string
  input?: Record<string, unknown>
  idempotencyKey?: string
}

export interface RunStart {
  id: string
  activity: string
  projectPath: string
  at: number
  trigger?: string
  step?: string
  progress?: RunProgress
  resume?: RunResume
  resumedFrom?: string
}

export interface RunUpdate {
  step?: string
  progress?: RunProgress
  /** Merged into the existing numbers. */
  stats?: Record<string, number>
  needsAttention?: string
  stoppable?: boolean
}

export interface RunFinish {
  state: Exclude<RunState, "running" | "interrupted">
  at: number
  step?: string
  error?: string
}

export type RunOp =
  | { kind: "start"; run: RunStart }
  | { kind: "update"; id: string; update: RunUpdate }
  | { kind: "log"; id: string; line: RunLogLine }
  | { kind: "finish"; id: string; finish: RunFinish }

export const MAX_LOG_LINES = 200
export const MAX_FINISHED_RUNS = 20

/** Makes a new run id from the time and a few random characters. */
export function newRunId(now = Date.now()): string {
  return `run-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** The stop functions of the runs one process is running. */
export function createRunStops() {
  const stops = new Map<string, () => void>()
  return {
    register(id: string, stop: () => void): void {
      stops.set(id, stop)
    },
    clear(id: string): void {
      stops.delete(id)
    },
    has: (id: string): boolean => stops.has(id),
    /** Returns false when this process does not run that run. */
    stop(id: string): boolean {
      const stop = stops.get(id)
      if (!stop) return false
      stop()
      return true
    },
  }
}

export type RunStops = ReturnType<typeof createRunStops>

/** The runs port on top of a function that applies operations; it adds ids and times. */
export function runsPortFrom(apply: (op: RunOp) => void, stops: RunStops = createRunStops()) {
  const safely = (op: RunOp) => {
    try {
      apply(op)
    } catch (err) {
      console.warn("[runs] Failed to record a run change:", err)
    }
  }
  return {
    start(run: Omit<RunStart, "id" | "at">): string {
      const at = Date.now()
      const id = newRunId(at)
      safely({ kind: "start", run: { ...run, id, at } })
      return id
    },
    update(id: string, update: RunUpdate): void {
      safely({ kind: "update", id, update })
    },
    log(id: string, text: string, options: Pick<RunLogLine, "level" | "refs"> = {}): void {
      safely({ kind: "log", id, line: { at: Date.now(), text, ...options } })
    },
    onStop(id: string, stop: () => void): void {
      stops.register(id, stop)
      safely({ kind: "update", id, update: { stoppable: true } })
    },
    finish(id: string, finish: Omit<RunFinish, "at">): void {
      stops.clear(id)
      safely({ kind: "finish", id, finish: { ...finish, at: Date.now() } })
    },
  }
}

/** A project path in one form, so `C:\W\` and `c:/w` count as the same project. */
export function pathKey(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "")
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//") ? normalized.toLowerCase() : normalized
}

/** Tells whether two project paths point to the same project, ignoring slash style and letter case on Windows. */
export function sameProject(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** Keeps the newest finished runs per activity and project; running runs always stay. */
export function trimRuns(runs: RunRecord[]): RunRecord[] {
  const kept = new Map<string, number>()
  const result: RunRecord[] = []
  for (const run of [...runs].sort((a, b) => b.startedAt - a.startedAt)) {
    if (run.state === "running") {
      result.push(run)
      continue
    }
    const key = `${pathKey(run.projectPath)}\n${run.activity}`
    const count = kept.get(key) ?? 0
    if (count >= MAX_FINISHED_RUNS) continue
    kept.set(key, count + 1)
    result.push(run)
  }
  return result.sort((a, b) => a.startedAt - b.startedAt)
}

/** Returns the changed run (or null when the operation did not apply) and the new list. */
export function applyRunOp(runs: RunRecord[], op: RunOp): { runs: RunRecord[]; changed: RunRecord | null } {
  if (op.kind === "start") {
    if (runs.some((run) => run.id === op.run.id)) return { runs, changed: null }
    const { at, ...rest } = op.run
    const run: RunRecord = { ...rest, state: "running", startedAt: at, log: [] }
    return { runs: trimRuns([...runs, run]), changed: run }
  }
  const index = runs.findIndex((run) => run.id === op.id)
  if (index < 0) return { runs, changed: null }
  const old = runs[index]
  let next: RunRecord
  switch (op.kind) {
    case "update": {
      const { stats, ...rest } = op.update
      next = { ...old, ...rest, ...(stats ? { stats: { ...old.stats, ...stats } } : {}) }
      break
    }
    case "log": {
      const log = [...old.log, op.line]
      next = { ...old, log: log.length > MAX_LOG_LINES ? log.slice(log.length - MAX_LOG_LINES) : log }
      break
    }
    case "finish": {
      if (old.state !== "running") return { runs, changed: null }
      next = {
        ...old,
        state: op.finish.state,
        endedAt: op.finish.at,
        step: op.finish.step ?? old.step,
        error: op.finish.error,
        stoppable: undefined,
      }
      break
    }
  }
  const updated = [...runs]
  updated[index] = next
  return { runs: op.kind === "finish" ? trimRuns(updated) : updated, changed: next }
}

/** Runs saved as running belonged to a process that is gone: they were interrupted. */
export function markInterrupted(runs: RunRecord[], at: number): RunRecord[] {
  return runs.map((run) => (run.state === "running" ? { ...run, state: "interrupted", endedAt: at, stoppable: undefined } : run))
}

/**
 * Interrupted runs to start once more: they can resume, were not themselves a resume
 * (so a run that crashes the worker every time does not loop), and nothing resumed them yet.
 */
export function runsToResume(runs: RunRecord[]): RunRecord[] {
  const alreadyResumed = new Set(runs.map((run) => run.resumedFrom).filter(Boolean))
  return runs.filter(
    (run) => run.state === "interrupted" && run.resume && !run.resumedFrom && !alreadyResumed.has(run.id),
  )
}

/** Checks that a value read from disk has the main fields of a run record. */
function isRunRecord(value: unknown): value is RunRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "activity" in value &&
    typeof value.activity === "string" &&
    "projectPath" in value &&
    typeof value.projectPath === "string" &&
    "startedAt" in value &&
    typeof value.startedAt === "number" &&
    "log" in value &&
    Array.isArray(value.log)
  )
}

/** Reads a saved list, dropping entries that are not runs. */
export function parseRuns(value: unknown): RunRecord[] {
  return Array.isArray(value) ? value.filter(isRunRecord) : []
}
