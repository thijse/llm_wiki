/**
 * The Review page, where the user handles everything that waits for a human decision.
 * It has five tabs: review items, people names, triage of imported items, lint findings and duplicate pages. Each tab shows how many items are open.
 * A sixth tab, Suggestions, appears only while a plugin has proposed entries for its files (such as mail rules).
 */
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { LintView } from "@/components/lint/lint-view"
import { isPeopleReviewItem } from "@/lib/review-items"
import { useDedupScanStore, type GroupUiEntry } from "@/stores/dedup-scan-store"
import { useLintStore } from "@/stores/lint-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { DuplicatesView } from "./duplicates-view"
import { PeopleReviewView } from "./people-review-view"
import { ReviewView } from "./review-view"
import { TriageReviewView } from "./triage-review-view"
import { SuggestionsReviewView, useManagedFileSuggestions } from "./suggestions-review-view"

export type ReviewTab = "review" | "people" | "triage" | "suggestions" | "lint" | "duplicates"

/** The views "people-review", "triage-review", "suggestions-review", "lint" and "duplicates" are tabs of the Review page. */
export function reviewTabFor(view: WikiState["activeView"]): ReviewTab {
  if (view === "people-review") return "people"
  if (view === "triage-review") return "triage"
  if (view === "suggestions-review") return "suggestions"
  return view === "lint" || view === "duplicates" ? view : "review"
}

/** Groups of the open project's latest scan that still wait for a decision. */
export function openDuplicateCount(scanProjectPath: string | null, groups: GroupUiEntry[], projectPath?: string): number {
  return projectPath && scanProjectPath === projectPath ? groups.filter((g) => !g.skipped).length : 0
}

/** The Review page: items that need a decision, people name resolution, lint findings and duplicate pages, as tabs. */
export function ReviewPage() {
  const { t } = useTranslation()
  const activeView = useWikiStore((s) => s.activeView)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const projectPath = useWikiStore((s) => s.project?.path)
  const pendingCount = useReviewStore((s) =>
    s.items.filter((i) => !i.resolved && !isPeopleReviewItem(i)).length,
  )
  const peopleCount = useReviewStore((s) =>
    s.items.filter((i) => !i.resolved && isPeopleReviewItem(i)).length,
  )
  const lintCount = useLintStore((s) => s.items.length)
  const duplicateCount = useDedupScanStore((s) => openDuplicateCount(s.projectPath, s.groups, projectPath))
  const suggestions = useManagedFileSuggestions(projectPath)
  const suggestionCount = suggestions.groups.reduce((n, g) => n + g.suggestions.length, 0)
  // After an accept the tab stays, so the user can still apply the new rules to imported items.
  const [acceptedHere, setAcceptedHere] = useState(false)
  const showSuggestions = suggestionCount > 0 || acceptedHere
  // The Suggestions tab is hidden when there is nothing to review; fall back to the main list then.
  const requested = reviewTabFor(activeView)
  const tab = requested === "suggestions" && !showSuggestions ? "review" : requested

  const tabClass = (active: boolean) =>
    `border-b-2 px-3 py-2 text-sm transition-colors ${
      active ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
    }`

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 gap-1 border-b px-2">
        <button type="button" className={tabClass(tab === "review")} onClick={() => setActiveView("review")}>
          {t("review.tabs.items", { count: pendingCount })}
        </button>
        <button type="button" className={tabClass(tab === "people")} onClick={() => setActiveView("people-review")}>
          {t("review.tabs.people", { count: peopleCount })}
        </button>
        <button type="button" className={tabClass(tab === "triage")} onClick={() => setActiveView("triage-review")}>
          {t("review.tabs.triage")}
        </button>
        {showSuggestions && (
          <button type="button" className={tabClass(tab === "suggestions")} onClick={() => setActiveView("suggestions-review")}>
            {t("review.tabs.suggestions", { count: suggestionCount })}
          </button>
        )}
        <button type="button" className={tabClass(tab === "lint")} onClick={() => setActiveView("lint")}>
          {t("review.tabs.lint", { count: lintCount })}
        </button>
        <button type="button" className={tabClass(tab === "duplicates")} onClick={() => setActiveView("duplicates")}>
          {t("review.tabs.duplicates", { count: duplicateCount })}
        </button>
      </div>
      <div className="min-h-0 flex-1">
        {tab === "lint" ? (
          <LintView />
        ) : tab === "duplicates" ? (
          <DuplicatesView />
        ) : tab === "people" ? (
          <PeopleReviewView />
        ) : tab === "triage" ? (
          <TriageReviewView />
        ) : tab === "suggestions" && projectPath ? (
          <SuggestionsReviewView
            projectPath={projectPath}
            groups={suggestions.groups}
            applyTargets={suggestions.applyTargets}
            onChanged={suggestions.refresh}
            onAccepted={() => setAcceptedHere(true)}
          />
        ) : (
          <ReviewView />
        )}
      </div>
    </div>
  )
}
