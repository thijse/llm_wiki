/**
 * The app window's entry to a lint pass (lint-pass.ts), which runs in the background worker; the
 * findings go to the lint store.
 */
import { workerCall } from "@/commands/worker"
import type { LintResult } from "@/lib/lint"
import type { LintPassOptions } from "@/lib/lint-pass"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useLintStore } from "@/stores/lint-store"

export type { LintPassOptions } from "@/lib/lint-pass"

/** The AI part of a pass reads the whole wiki; that can take a while. */
const LINT_TIMEOUT_MS = 60 * 60_000

/** Asks the worker to stop the running lint pass; a failure is only logged. */
export function stopLintPass(): void {
  workerCall("lint.stop").catch((err: unknown) => console.error("[lint] Stopping the pass failed:", err))
}

/** Returns the findings, or null when a pass is already running or this one was stopped. */
export async function runLintPass(projectPath: string, options: LintPassOptions = {}): Promise<LintResult[] | null> {
  useLintStore.getState().clearItems()
  await pushSettingsToWorker()
  const found = await workerCall<LintResult[] | null>("lint.run", { projectPath, ...options }, LINT_TIMEOUT_MS)
  if (found) useLintStore.getState().addItems(found)
  return found
}
