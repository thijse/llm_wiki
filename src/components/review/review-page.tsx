import { useTranslation } from "react-i18next"
import { LintView } from "@/components/lint/lint-view"
import { useLintStore } from "@/stores/lint-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { ReviewView } from "./review-view"

/** The Review page: items that need a decision, and lint findings, as two tabs. */
export function ReviewPage() {
  const { t } = useTranslation()
  const activeView = useWikiStore((s) => s.activeView)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const pendingCount = useReviewStore((s) => s.items.filter((i) => !i.resolved).length)
  const lintCount = useLintStore((s) => s.items.length)
  const tab = activeView === "lint" ? "lint" : "review"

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
        <button type="button" className={tabClass(tab === "lint")} onClick={() => setActiveView("lint")}>
          {t("review.tabs.lint", { count: lintCount })}
        </button>
      </div>
      <div className="min-h-0 flex-1">{tab === "lint" ? <LintView /> : <ReviewView />}</div>
    </div>
  )
}
