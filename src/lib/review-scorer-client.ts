/** The app window's way to AI review scoring: in the background worker when it is on, otherwise here. */
import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import type { ReviewItem } from "@/lib/review-items"
import { pushSettingsToWorker } from "@/lib/worker-settings"

/** One model call per 50 items; a large review list takes many calls. */
const SCORE_TIMEOUT_MS = 60 * 60_000

/** Scores the given unscored pending items; returns how many got a score. */
export async function scoreReviews(projectPath: string, unscored: ReviewItem[]): Promise<number> {
  if (queueMode() === "worker") {
    await pushSettingsToWorker()
    return workerCall<number>("reviews.score", { projectPath, ids: unscored.map((item) => item.id) }, SCORE_TIMEOUT_MS)
  }
  const { scorePendingReviews } = await import("@/lib/review-scorer")
  return scorePendingReviews(projectPath, unscored)
}
