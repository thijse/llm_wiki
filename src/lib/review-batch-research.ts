/**
 * Helpers for starting web research from review items, one at a time or for
 * several selected items. They pick the topic and queries for each item and
 * skip items that cannot be researched or already have research running.
 */
import type { ReviewItem } from "@/stores/review-store"
import { groundBareResearchQueries } from "@/lib/research-query-grounding"

const ACTIVE_RESEARCH_STATUSES = new Set([
  "queued",
  "searching",
  "synthesizing",
  "saving",
])

/** Only suggestions and missing-page items can be researched. */
export function reviewSupportsResearch(item: ReviewItem): boolean {
  return item.type === "suggestion" || item.type === "missing-page"
}

/** Uses the item's title as the topic, or the first line of its description when the title is empty. */
export function reviewResearchTopic(item: ReviewItem): string {
  return item.title.trim() || item.description.split("\n")[0]?.trim() || ""
}

/** Returns the item's own search queries, or the topic, made specific with the item's description. */
export function reviewResearchQueries(item: ReviewItem, topic = reviewResearchTopic(item)): string[] {
  return groundBareResearchQueries(
    item.searchQueries?.length ? item.searchQueries : [topic],
    topic,
    item.description,
    [item.title],
  )
}

/** Returns the selected, unresolved items that can be researched and do not already have a research task in progress. */
export function selectedResearchReviews(
  items: ReviewItem[],
  selectedIds: ReadonlySet<string>,
  researchTasks: Array<{ sourceReviewId?: string; status: string }>,
): ReviewItem[] {
  const activeReviewIds = new Set(
    researchTasks
      .filter((task) => task.sourceReviewId && ACTIVE_RESEARCH_STATUSES.has(task.status))
      .map((task) => task.sourceReviewId as string),
  )
  return items.filter((item) =>
    !item.resolved &&
    selectedIds.has(item.id) &&
    reviewSupportsResearch(item) &&
    !activeReviewIds.has(item.id),
  )
}
