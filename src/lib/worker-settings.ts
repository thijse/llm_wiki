/** Keeps the background worker's copy of the workflow settings equal to the app window's. */
import { workerNotify } from "@/commands/worker"
import type { WorkflowSettings } from "@/ports"
import { useWikiStore } from "@/stores/wiki-store"

/** The settings the background worker needs, copied from the app window's store. */
export function workflowSettingsSnapshot(): WorkflowSettings {
  const s = useWikiStore.getState()
  return {
    project: s.project,
    llmConfig: s.llmConfig,
    providerConfigs: s.providerConfigs,
    taskModelRouting: s.taskModelRouting,
    projectLlmOverride: s.projectLlmOverride,
    customLlmPresets: s.customLlmPresets,
    embeddingConfig: s.embeddingConfig,
    multimodalConfig: s.multimodalConfig,
    mineruConfig: s.mineruConfig,
    outputLanguage: s.outputLanguage,
    sourceWatchConfig: s.sourceWatchConfig,
    proxyConfig: s.proxyConfig,
    searchApiConfig: s.searchApiConfig,
  }
}

let lastSent = ""

/** Sends the current settings if they changed since the last send. */
export async function pushSettingsToWorker(): Promise<void> {
  const settings = workflowSettingsSnapshot()
  const serialized = JSON.stringify(settings)
  if (serialized === lastSent) return
  lastSent = serialized
  await workerNotify("settings.update", { settings })
}

const PUSH_DELAY_MS = 100

/** Pushes the settings now and after every store change (debounced). Returns a stop function. */
export function startSettingsSync(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const push = () => {
    pushSettingsToWorker().catch((err: unknown) => console.error("[Worker] Failed to send settings:", err))
  }
  push()
  const unsubscribe = useWikiStore.subscribe(() => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(push, PUSH_DELAY_MS)
  })
  return () => {
    if (timer) clearTimeout(timer)
    unsubscribe()
  }
}
