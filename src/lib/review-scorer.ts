/**
 * AI triage scoring for pending review items.
 *
 * A wiki's review queue can grow to thousands of items (mostly
 * low-value suggestions). Scoring every item individually would cost
 * thousands of LLM calls, so we score in batches: one call returns
 * score + tier + reason for ~50 items. 1882 items → ~38 calls.
 *
 * Scores are written back onto the ReviewItem (aiScore / aiTier /
 * aiReason) so they persist through the normal review.json autosave
 * and survive reloads — re-scoring a large queue is expensive and
 * should not be needed more than once.
 */

import type { ReviewItem, ReviewScore, ReviewTier } from "@/lib/review-items"
import { activity as activityPort, reviews } from "@/ports"
import { streamChat } from "@/lib/llm-client"
import { getTaskLlmConfig } from "@/lib/llm-task-routing"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { resolveIngestReasoning } from "@/lib/reasoning-capabilities"
import { extractJsonObject } from "@/lib/sweep-reviews"

/** Batch size = one LLM call per N items. 50 keeps ~1882 under 40 calls. */
export const SCORE_BATCH_SIZE = 50
const SCORE_MAX_TOKENS = 4096
const MAX_DESC_CHARS = 160
const MAX_REASON_CHARS = 120
export const TIER_KEEP_MIN = 80
export const TIER_DROP_MAX = 39

/**
 * Map a score to a tier. The tier is always derived here, never taken from
 * the model, so the badge colour, the filter chip and the number agree.
 * Contradictions never land in "drop": the model sees only a short excerpt
 * and cannot tell which side of a conflicting fact is wrong.
 */
export function tierForItem(type: ReviewItem["type"], score: number): ReviewTier {
  if (score >= TIER_KEEP_MIN) return "keep"
  if (score <= TIER_DROP_MAX && type !== "contradiction" && type !== "discussion") return "drop"
  return "maybe"
}

/** Turns a score from the model into a whole number from 0 to 100, or null if it is not a number. */
function validateScore(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
  return Math.max(0, Math.min(100, Math.round(raw)))
}

/** Returns the items the model placed in this tier, or all items for "all". */
export function itemsInTier(items: ReviewItem[], tier: ReviewTier | "all"): ReviewItem[] {
  return tier === "all" ? items : items.filter((item) => item.aiTier === tier)
}

/** Selected ids restricted to visible items, so bulk actions never reach hidden ones. */
export function selectedVisibleIds(visible: ReviewItem[], selected: ReadonlySet<string>): string[] {
  return visible.map((item) => item.id).filter((id) => selected.has(id))
}

/**
 * Build the scoring prompt for one batch. Items the model leaves out stay
 * unscored and are offered again by the next "Score remaining" run.
 */
export function buildScoringPrompt(items: ReviewItem[]): string {
  const list = items
    .map((r) => {
      const affected = r.affectedPages?.length ? ` | affected: ${r.affectedPages.join(", ")}` : ""
      const desc = r.description ? ` — ${r.description.slice(0, MAX_DESC_CHARS).replace(/\n+/g, " ")}` : ""
      return `- id=${r.id} [${r.type}] ${r.title}${desc}${affected}`
    })
    .join("\n")

  return [
    "You are triaging a review queue for a personal knowledge wiki.",
    "Each item is a suggestion raised while ingesting source material: it may be a valuable gap worth acting on, or low-value noise.",
    "",
    "Rate each item's VALUE to the wiki owner on a 0-100 scale:",
    "- 80-100: genuinely worth acting on — a real knowledge gap, a real contradiction to resolve, a missing page that should exist, or a suggestion that would add substantial new content. These are rare.",
    "- 40-79: plausibly useful but not urgent or not clearly actionable.",
    "- 0-39: noise — vague advice, already-covered topics, duplicate of existing content, or suggestions too generic to act on.",
    "",
    "Be strict: most items should score below 80. Only score 80 or more for something you would genuinely act on.",
    "",
    "Items:",
    list,
    "",
    'Respond with ONLY a JSON object: {"scores": [{"id": "<review id>", "score": <0-100 int>, "reason": "<short reason, max ~20 words>"}]}',
    "Include every item id from the list above exactly once.",
    "Do not wrap in markdown fences. Do not add commentary.",
  ].join("\n")
}

/** Parse the LLM response into validated scores for this batch's items. */
export function parseScoresResponse(raw: string, batch: ReviewItem[]): ReviewScore[] {
  const cleaned = extractJsonObject(raw)
  if (!cleaned) return []

  let parsed: { scores?: unknown }
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return []
  }
  if (!parsed || !Array.isArray(parsed.scores)) return []

  const typeById = new Map(batch.map((item) => [item.id, item.type]))
  const out = new Map<string, ReviewScore>()
  for (const entry of parsed.scores) {
    if (!entry || typeof entry !== "object") continue
    const { id, score, reason } = entry as Record<string, unknown>
    if (typeof id !== "string" || out.has(id)) continue
    const type = typeById.get(id)
    const s = validateScore(score)
    if (!type || s === null) continue
    out.set(id, {
      id,
      score: s,
      tier: tierForItem(type, s),
      reason: typeof reason === "string" ? reason.slice(0, MAX_REASON_CHARS) : "",
    })
  }
  return [...out.values()]
}

interface ScorerOptions {
  signal?: AbortSignal
  /** Called after each batch completes (scoredCount/totalCount). */
  onProgress?: (scored: number, total: number) => void
}

/**
 * Score the given pending review items of `projectPath` in batches. Saves the results on the items
 * (aiScore/aiTier/aiReason) through the review port.
 *
 * Returns the number of items successfully scored. Never throws for a bad
 * batch — that batch's items are simply left unscored so a transient LLM
 * failure doesn't kill the whole pass.
 */
export async function scorePendingReviews(
  projectPath: string,
  pending: ReviewItem[],
  options: ScorerOptions = {},
): Promise<number> {
  const { signal } = options
  if (pending.length === 0 || signal?.aborted) return 0

  const llmConfig = getTaskLlmConfig("ingest")
  if (!hasUsableLlm(llmConfig)) return 0

  const activity = activityPort()
  const activityId = activity.addItem({
    type: "query",
    title: "Review triage",
    status: "running",
    detail: `Scoring ${pending.length} pending reviews…`,
    filesWritten: [],
  })
  const requestConfig = { ...llmConfig, streamingEnabled: false }
  const requestOverrides = {
    temperature: 0.1,
    reasoning: resolveIngestReasoning(llmConfig),
    max_tokens: SCORE_MAX_TOKENS,
  }

  let scoredTotal = 0
  try {
    for (let start = 0; start < pending.length && !signal?.aborted; start += SCORE_BATCH_SIZE) {
      const batch = pending.slice(start, start + SCORE_BATCH_SIZE)
      const prompt = buildScoringPrompt(batch)

      let raw = ""
      let hadError = false
      try {
        await streamChat(
          requestConfig,
          [{ role: "user", content: prompt }],
          {
            onToken: (token) => { raw += token },
            onDone: () => {},
            onError: (err) => {
              hadError = true
              console.warn("[Review Scorer] LLM error:", err.message)
            },
          },
          signal,
          requestOverrides,
        )
      } catch (err) {
        console.warn("[Review Scorer] LLM call failed:", err)
        hadError = true
      }

      if (hadError || signal?.aborted || !raw.trim()) {
        options.onProgress?.(scoredTotal, pending.length)
        continue
      }

      // Count only items still unscored; setAiScores never overwrites a score.
      const unscored = new Set(
        (await reviews().list(projectPath)).filter((i) => i.aiScore === undefined).map((i) => i.id),
      )
      const updates = parseScoresResponse(raw, batch).filter((s) => unscored.has(s.id))
      if (updates.length > 0) await reviews().apply(projectPath, [{ kind: "setAiScores", scores: updates }])
      scoredTotal += updates.length

      options.onProgress?.(scoredTotal, pending.length)
    }

    activity.updateItem(activityId, {
      status: signal?.aborted ? "error" : "done",
      detail: signal?.aborted
        ? "Review triage cancelled"
        : `Scored ${scoredTotal} / ${pending.length} review items`,
    })
  } catch (err) {
    activity.updateItem(activityId, {
      status: "error",
      detail: `Review triage failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  return scoredTotal
}
