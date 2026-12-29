/**
 * Shared window state (a zustand store) for the Review queue: questions and suggestions that wait for
 * the user's decision. When the background worker owns the project's `review.json`, changes made here
 * are also sent to the worker, which saves them.
 */
import { create } from "zustand"
import {
  applyReviewOps,
  normalizeReviewItems,
  type NewReviewItem,
  type ReviewItem,
  type ReviewOp,
  type ReviewScore,
} from "@/lib/review-items"
import { useWikiStore } from "@/stores/wiki-store"

export {
  normalizeReviewItems,
  reviewIdFor,
  type ReviewItem,
  type ReviewOption,
  type ReviewScore,
  type ReviewTier,
} from "@/lib/review-items"

interface ReviewState {
  items: ReviewItem[]
  addItem: (item: NewReviewItem) => void
  addItems: (items: NewReviewItem[]) => void
  /** Replaces the list (project load, or the owner's latest list); not forwarded. */
  setItems: (items: ReviewItem[]) => void
  /** Changes the list here and, when another process owns `review.json`, sends the change there. */
  applyOps: (ops: ReviewOp[]) => void
  resolveItem: (id: string, action: string) => void
  dismissItem: (id: string) => void
  clearResolved: () => void
  /** Apply AI triage scores; keeps existing scores when already set. */
  setAiScores: (scores: ReviewScore[]) => void
}

export type ReviewForwarder = (projectPath: string, ops: ReviewOp[]) => Promise<void>

let forwarder: ReviewForwarder | null = null

/** Set when the background worker owns `review.json`; the window then never writes it. */
export function setReviewForwarder(next: ReviewForwarder | null): void {
  forwarder = next
}

/** Returns the function that sends review changes to the worker, or null when the window owns the file. */
export function reviewForwarder(): ReviewForwarder | null {
  return forwarder
}

export const useReviewStore = create<ReviewState>((set, get) => ({
  items: [],

  addItem: (item) => get().applyOps([{ kind: "add", items: [item] }]),

  addItems: (items) => get().applyOps([{ kind: "add", items }]),

  setItems: (items) => {
    // Migrate-on-load: remap every item to its content-stable id, collapsing any that share one
    // (resolved wins). Idempotent, so no migration-version flag is needed.
    set({ items: normalizeReviewItems(items) })
  },

  applyOps: (ops) => {
    const result = applyReviewOps(get().items, ops)
    if (result.changed) set({ items: result.items })
    const projectPath = useWikiStore.getState().project?.path
    if (forwarder && projectPath) {
      forwarder(projectPath, ops).catch((err: unknown) => console.warn("[Reviews] The background worker did not take the change:", err))
    }
  },

  resolveItem: (id, action) => get().applyOps([{ kind: "resolve", ids: [id], action }]),

  dismissItem: (id) => get().applyOps([{ kind: "dismiss", ids: [id] }]),

  clearResolved: () => get().applyOps([{ kind: "clearResolved" }]),

  setAiScores: (scores) => get().applyOps([{ kind: "setAiScores", scores }]),
}))
