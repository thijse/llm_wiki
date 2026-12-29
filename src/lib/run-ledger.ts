/**
 * The run ledger keeps the record of every run (one go of an activity such as ingest or lint) for each
 * project. It saves the records to disk a short time after they change and tells listeners about changes.
 */
import { applyRunOp, markInterrupted, parseRuns, sameProject, trimRuns, type RunOp, type RunRecord } from "@/lib/runs"

export interface RunLedgerIo {
  /** The saved runs of a project (parsed JSON), or null when there are none. */
  load(projectPath: string): Promise<unknown>
  save(projectPath: string, runs: RunRecord[]): Promise<void>
  /** A run changed; called at once for start and finish, otherwise at most every `notifyMs`. */
  onChange(run: RunRecord): void
  now?: () => number
}

const NOTIFY_MS = 300
const SAVE_MS = 2000

/** A project path in one form (forward slashes, no trailing slash, lower case) for use as a map key. */
function projectKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

/**
 * Keeps the runs of every project in memory and in `.llm-wiki/runs.json`. One ledger per process
 * that owns the runs (the worker when it is on, otherwise the app window).
 */
export function createRunLedger(io: RunLedgerIo) {
  const now = io.now ?? Date.now
  let runs: RunRecord[] = []
  const loads = new Map<string, Promise<void>>()
  const saveChains = new Map<string, Promise<void>>()
  const saveTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; projectPath: string }>()
  const notifyTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function projectRuns(projectPath: string): RunRecord[] {
    return runs.filter((run) => sameProject(run.projectPath, projectPath))
  }

  function saveNow(projectPath: string): Promise<void> {
    const key = projectKey(projectPath)
    const pending = saveTimers.get(key)
    if (pending) {
      clearTimeout(pending.timer)
      saveTimers.delete(key)
    }
    const previous = saveChains.get(key) ?? Promise.resolve()
    // Loading first: otherwise a new run would overwrite the saved history.
    const next = previous
      .then(() => ensureLoaded(projectPath))
      .then(() => io.save(projectPath, projectRuns(projectPath)))
      .catch((err: unknown) => console.warn(`[runs] Failed to save the runs of ${projectPath}:`, err))
    saveChains.set(key, next)
    return next
  }

  function saveSoon(projectPath: string): void {
    const key = projectKey(projectPath)
    if (saveTimers.has(key)) return
    saveTimers.set(key, {
      projectPath,
      timer: setTimeout(() => {
        saveTimers.delete(key)
        saveNow(projectPath).catch(() => { /* saveNow logs its own errors and never rejects */ })
      }, SAVE_MS),
    })
  }

  function notifyNow(id: string): void {
    const pending = notifyTimers.get(id)
    if (pending) {
      clearTimeout(pending)
      notifyTimers.delete(id)
    }
    const run = runs.find((r) => r.id === id)
    if (run) io.onChange(run)
  }

  function notifySoon(id: string): void {
    if (notifyTimers.has(id)) return
    notifyTimers.set(
      id,
      setTimeout(() => {
        notifyTimers.delete(id)
        notifyNow(id)
      }, NOTIFY_MS),
    )
  }

  function ensureLoaded(projectPath: string): Promise<void> {
    const key = projectKey(projectPath)
    const existing = loads.get(key)
    if (existing) return existing
    const load = io
      .load(projectPath)
      .then((raw) => {
        const saved = parseRuns(raw)
        const restored = markInterrupted(saved, now())
        const known = new Set(runs.map((run) => run.id))
        runs = trimRuns([...restored.filter((run) => !known.has(run.id)), ...runs])
        if (saved.some((run) => run.state === "running")) {
          for (const run of restored) if (!known.has(run.id) && run.state === "interrupted") io.onChange(run)
          saveSoon(projectPath)
        }
      })
      .catch((err: unknown) => console.warn(`[runs] Failed to load the runs of ${projectPath}:`, err))
    loads.set(key, load)
    return load
  }

  return {
    /** Applies one change; returns the changed run, or null when it did not apply. */
    apply(op: RunOp): RunRecord | null {
      const result = applyRunOp(runs, op)
      runs = result.runs
      const run = result.changed
      if (!run) return null
      if (op.kind === "start") ensureLoaded(run.projectPath).catch(() => { /* ensureLoaded logs its own errors */ })
      if (op.kind === "start" || op.kind === "finish") {
        notifyNow(run.id)
        saveNow(run.projectPath).catch(() => { /* saveNow logs its own errors and never rejects */ })
      } else {
        notifySoon(run.id)
        saveSoon(run.projectPath)
      }
      return run
    },
    /** The runs of a project, including the saved ones. */
    async list(projectPath: string): Promise<RunRecord[]> {
      await ensureLoaded(projectPath)
      return projectRuns(projectPath)
    },
    /** The runs in memory, for every project. */
    all: (): RunRecord[] => runs,
    /** Sends pending notifications and writes pending saves now (before the process ends). */
    async flush(): Promise<void> {
      for (const id of [...notifyTimers.keys()]) notifyNow(id)
      await Promise.all([...saveTimers.values()].map(({ projectPath }) => saveNow(projectPath)))
      await Promise.all(saveChains.values())
    },
  }
}

export type RunLedger = ReturnType<typeof createRunLedger>
