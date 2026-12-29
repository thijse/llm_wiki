/**
 * Saves the review list, the lint list and the chat history of the open project to disk a short
 * time after they change, so the user never has to save them by hand.
 *
 * When the user switches projects, saving is paused so that the emptied stores are not written over
 * the project that is being closed.
 */
import { reviewForwarder, useReviewStore } from "@/stores/review-store"
import { useLintStore } from "@/stores/lint-store"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { saveReviewItems, saveLintItems, saveChatHistory, saveChatPreferences } from "./persist"
import { reportSaveError } from "./save-errors"

let reviewTimer: ReturnType<typeof setTimeout> | null = null
let lintTimer: ReturnType<typeof setTimeout> | null = null
let chatTimer: ReturnType<typeof setTimeout> | null = null

// While suspended, the store subscriptions skip writing. This is essential
// during a project switch: resetProjectState() clears every store to empty,
// and without this guard the debounced callbacks would persist those empty
// arrays back to the OUTGOING project's .llm-wiki/*.json — wiping its pending
// review / deep-research items. The switch flow flushes real data to disk via
// flushAndSuspendAutoSave() first, then resumes once the new project loads.
let suspended = false

/** Cancels any save that is still waiting to run. */
function clearTimers(): void {
  if (reviewTimer) { clearTimeout(reviewTimer); reviewTimer = null }
  if (lintTimer) { clearTimeout(lintTimer); lintTimer = null }
  if (chatTimer) { clearTimeout(chatTimer); chatTimer = null }
}

/**
 * Immediately persist the current stores to the current project, then stop
 * auto-save from firing until resumeAutoSave() is called. Must be invoked
 * before resetProjectState() clears the stores on a project switch.
 */
export async function flushAndSuspendAutoSave(): Promise<void> {
  suspended = true
  clearTimers()
  const projectPath = useWikiStore.getState().project?.path
  if (!projectPath) return
  const review = useReviewStore.getState().items
  const lint = useLintStore.getState().items
  const chat = useChatStore.getState()
  const report = (what: string) => (err: unknown) => reportSaveError(what, err)
  await Promise.all([
    // With the background worker on, it owns review.json and has written every change already.
    reviewForwarder() ? Promise.resolve() : saveReviewItems(projectPath, review).catch(report("the review list")),
    saveLintItems(projectPath, lint).catch(report("the lint list")),
    saveChatPreferences(projectPath, {
      useWebSearch: chat.useWebSearch,
      useAnyTxtSearch: chat.useAnyTxtSearch,
      agentMode: chat.agentMode,
      retrievalMode: chat.retrievalMode,
      selectedSkills: chat.selectedSkills,
      disabledSkills: chat.disabledSkills,
    }).catch(report("the chat settings")),
    chat.isStreaming
      ? Promise.resolve()
      : saveChatHistory(projectPath, chat.conversations, chat.messages).catch(report("the chat history")),
  ])
}

/** Lets store changes be saved again after `flushAndSuspendAutoSave()`. */
export function resumeAutoSave(): void {
  suspended = false
}

/**
 * Run a project-switch/open operation while auto-save is suspended. If the
 * operation fails, onFailure runs before auto-save resumes so callers can clear
 * any half-loaded project path before store changes are allowed to persist.
 */
export async function runWithSuspendedAutoSave<T>(
  action: () => Promise<T>,
  onFailure?: () => void,
): Promise<T> {
  await flushAndSuspendAutoSave()
  try {
    return await action()
  } catch (err) {
    try {
      onFailure?.()
    } catch (cleanupErr) {
      console.warn("Failed to clean up after suspended auto-save operation:", cleanupErr)
    }
    throw err
  } finally {
    resumeAutoSave()
  }
}

/**
 * Watches the review, lint and chat stores and saves them one or two seconds after the last change.
 * Chat is not saved while an answer is still streaming in.
 */
export function setupAutoSave(): void {
  // Auto-save review items (debounced 1s)
  useReviewStore.subscribe((state) => {
    if (suspended || reviewForwarder()) return
    const projectPath = useWikiStore.getState().project?.path
    if (reviewTimer) clearTimeout(reviewTimer)
    reviewTimer = setTimeout(() => {
      if (projectPath) {
        saveReviewItems(projectPath, state.items).catch((err: unknown) => reportSaveError("the review list", err))
      }
    }, 1000)
  })

  // Auto-save lint items (debounced 1s)
  useLintStore.subscribe((state) => {
    if (suspended) return
    const projectPath = useWikiStore.getState().project?.path
    if (lintTimer) clearTimeout(lintTimer)
    lintTimer = setTimeout(() => {
      if (projectPath) {
        saveLintItems(projectPath, state.items).catch((err: unknown) => reportSaveError("the lint list", err))
      }
    }, 1000)
  })

  // Auto-save chat conversations and messages (debounced 2s, skip during streaming)
  useChatStore.subscribe((state) => {
    if (suspended) return
    if (state.isStreaming) return
    const projectPath = useWikiStore.getState().project?.path
    if (chatTimer) clearTimeout(chatTimer)
    chatTimer = setTimeout(() => {
      if (projectPath) {
        saveChatPreferences(projectPath, {
          useWebSearch: state.useWebSearch,
          useAnyTxtSearch: state.useAnyTxtSearch,
          agentMode: state.agentMode,
          retrievalMode: state.retrievalMode,
          selectedSkills: state.selectedSkills,
          disabledSkills: state.disabledSkills,
        }).catch((err: unknown) => reportSaveError("the chat settings", err))
        saveChatHistory(projectPath, state.conversations, state.messages)
          .catch((err: unknown) => reportSaveError("the chat history", err))
      }
    }, 2000)
  })
}
