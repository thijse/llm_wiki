/**
 * One lint pass, started from the Lint page or the Activity page. Runs in the app window; it is
 * recorded as an "lint" run, and its findings go to the lint store.
 */
import { runSemanticLint, runStructuralLint, type LintResult } from "@/lib/lint"
import { loadLintConfig, type LintConfig } from "@/lib/lint-config"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { normalizePath } from "@/lib/path-utils"
import { registerRunAbort, stopRun } from "@/lib/window-runs"
import { runs } from "@/ports"
import { useLintStore } from "@/stores/lint-store"
import { useWikiStore } from "@/stores/wiki-store"

export interface LintPassOptions {
  /** Defaults to the project's saved rules. */
  config?: LintConfig
  semantic?: boolean
  trigger?: string
}

let activeRunId: string | null = null

export function stopLintPass(): void {
  if (activeRunId) stopRun(activeRunId)
}

const TYPE_NAMES: Record<LintResult["type"], string> = {
  orphan: "Pages without links to them",
  "broken-link": "Broken links",
  "no-outlinks": "Pages without links to other pages",
  semantic: "Content problems found by the AI",
}

/** Returns the findings, or null when a pass is already running or this one was stopped. */
export async function runLintPass(projectPath: string, options: LintPassOptions = {}): Promise<LintResult[] | null> {
  if (activeRunId) return null
  const pp = normalizePath(projectPath)
  const controller = new AbortController()
  const run = runs().start({ activity: "lint", projectPath: pp, trigger: options.trigger ?? "manual", step: "Checking pages" })
  activeRunId = run
  const unregister = registerRunAbort(run, controller)
  useLintStore.getState().clearItems()
  try {
    const config = options.config ?? (await loadLintConfig(pp))
    const structural = await runStructuralLint(pp, {
      signal: controller.signal,
      config,
      onProgress: (completed, total) => runs().update(run, { progress: { done: completed, total } }),
    })
    let all = structural
    const { llmConfig } = useWikiStore.getState()
    if (options.semantic && hasUsableLlm(llmConfig)) {
      runs().update(run, { step: "Checking content with the AI", progress: undefined })
      all = [...structural, ...(await runSemanticLint(pp, llmConfig, controller.signal))]
    }
    if (controller.signal.aborted) throw new DOMException("Lint stopped", "AbortError")
    useLintStore.getState().addItems(all)

    const warnings = all.filter((r) => r.severity === "warning").length
    for (const [type, name] of Object.entries(TYPE_NAMES)) {
      const found = all.filter((r) => r.type === type)
      if (found.length === 0) continue
      runs().log(run, `${name}: ${found.length}`, {
        level: found.some((r) => r.severity === "warning") ? "warn" : "info",
        refs: found.slice(0, 100).map((r) => ({
          kind: "page" as const,
          path: `wiki/${r.page.endsWith(".md") ? r.page : `${r.page}.md`}`,
        })),
      })
    }
    runs().update(run, { stats: { warnings, info: all.length - warnings } })
    runs().finish(run, {
      state: "done",
      step: all.length === 0 ? "No problems found" : `${warnings} warning(s), ${all.length - warnings} note(s); see Review, Lint findings`,
    })
    return all
  } catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      runs().finish(run, { state: "stopped", step: "Stopped" })
      return null
    }
    runs().finish(run, { state: "failed", step: "Lint failed", error: err instanceof Error ? err.message : String(err) })
    throw err
  } finally {
    unregister()
    activeRunId = null
  }
}
