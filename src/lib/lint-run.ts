/**
 * The app window's entry to a lint pass (lint-pass.ts): it runs in the background worker when that
 * is on, otherwise here; either way the findings go to the lint store.
 */
import { workerCall } from "@/commands/worker"
import type { LintResult } from "@/lib/lint"
import { lintPass, stopLintPass as stopLocalLintPass, type LintPassOptions } from "@/lib/lint-pass"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { useLintStore } from "@/stores/lint-store"

export type { LintPassOptions } from "@/lib/lint-pass"

/** The AI part of a pass reads the whole wiki; that can take a while. */
const LINT_TIMEOUT_MS = 60 * 60_000

export function stopLintPass(): void {
  if (queueMode() === "worker") {
    workerCall("lint.stop").catch((err: unknown) => console.error("[lint] Stopping the pass failed:", err))
    return
  }
  stopLocalLintPass()
}

/** Returns the findings, or null when a pass is already running or this one was stopped. */
export async function runLintPass(projectPath: string, options: LintPassOptions = {}): Promise<LintResult[] | null> {
  useLintStore.getState().clearItems()
  let found: LintResult[] | null
  if (queueMode() === "worker") {
    await pushSettingsToWorker()
    found = await workerCall<LintResult[] | null>("lint.run", { projectPath, ...options }, LINT_TIMEOUT_MS)
  } else {
    found = await lintPass(projectPath, options)
  }
  if (found) useLintStore.getState().addItems(found)
  return found
}
