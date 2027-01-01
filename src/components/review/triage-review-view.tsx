/**
 * The Triage tab of the Review page. It lists imported items that a plugin was unsure about and kept out of raw/sources, each with a suggested summary.
 * For each item the user chooses: important work, less important work, personal, or skip. The choice is sent back to the plugin.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Inbox, RefreshCw, ShieldAlert, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { TriageInboxItem } from "@/lib/source-triage"
import { fetchTriageInbox, resolveTriageItem } from "@/lib/triage-client"
import type { TriageResolutionAction } from "@/lib/triage-inbox-service"
import { useWikiStore } from "@/stores/wiki-store"

/** Loads the triage inbox of the open project and sends the user's choice for each item back to its plugin. */
export function TriageReviewView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [items, setItems] = useState<TriageInboxItem[]>([])
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!project?.path) {
      setItems([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      setItems(await fetchTriageInbox(project.path))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [project?.path])

  useEffect(() => {
    refresh().catch(() => undefined)
  }, [refresh])

  const handleResolve = (item: TriageInboxItem, action: TriageResolutionAction) => {
    if (!project?.path) return
    const key = `${item.pluginId}::${item.id}`
    setBusyKey(key)
    setError(null)
    resolveTriageItem(project.path, item.pluginId, item.id, action)
      .then((next) => setItems(next))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusyKey(null))
  }

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t("activityPage.noProject")}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold">{t("triageReview.title")}</h3>
          <p className="text-xs text-muted-foreground">{t("triageReview.description")}</p>
        </div>
        <Button size="sm" variant="outline" disabled={loading} onClick={() => { refresh().catch(() => undefined) }}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          {t("settings.sections.plugins.reload")}
        </Button>
      </div>

      {error && <p className="px-4 pt-3 text-xs text-destructive">{error}</p>}

      <div className="flex-1 overflow-y-auto p-4">
        {items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
            <Inbox className="h-8 w-8 opacity-50" />
            <p>{t("triageReview.empty")}</p>
          </div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => {
              const key = `${item.pluginId}::${item.id}`
              const busy = busyKey === key
              return (
                <div key={key} className="space-y-2 rounded-lg border bg-card p-4 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{item.title}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {item.pluginId}
                        </span>
                        {item.date && (
                          <span className="text-xs text-muted-foreground">{item.date}</span>
                        )}
                        {item.category && (
                          <span className="rounded border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {item.category}
                          </span>
                        )}
                      </div>
                      {item.reason && (
                        <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">
                          {item.reason}
                        </p>
                      )}
                      {(item.suggestedScope !== "unsure" || item.suggestedValue !== "unsure") && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t("triageReview.modelLeaning", {
                            scope: item.suggestedScope,
                            value: item.mode === "scope-only" ? "-" : item.suggestedValue,
                          })}
                        </p>
                      )}
                    </div>
                  </div>

                  {item.knowledge && (
                    <p className="rounded bg-muted/40 px-2.5 py-1.5 text-xs">
                      <span className="font-medium">{t("triageReview.suggestedSummary")}: </span>
                      {item.knowledge}
                    </p>
                  )}

                  {item.quote && (
                    <blockquote className="border-l-2 pl-2.5 text-xs italic text-muted-foreground">
                      {item.quote}
                    </blockquote>
                  )}

                  <details>
                    <summary className="cursor-pointer text-xs text-muted-foreground">
                      {t("triageReview.showText")}
                    </summary>
                    <pre className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap rounded border bg-muted/20 p-2.5 font-mono text-xs text-muted-foreground">
                      {item.previewText}
                    </pre>
                  </details>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => handleResolve(item, "work-high")}
                    >
                      <Check className="mr-1 h-3.5 w-3.5" />
                      {item.mode === "scope-only" ? t("triageReview.actions.work") : t("triageReview.actions.workHigh")}
                    </Button>
                    {/* A connector that only asks work or personal has no digest line to offer. */}
                    {item.mode !== "scope-only" && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => handleResolve(item, "work-low")}
                      >
                        {t("triageReview.actions.workLow")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => handleResolve(item, "personal")}
                    >
                      <ShieldAlert className="mr-1 h-3.5 w-3.5" />
                      {t("triageReview.actions.personal")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => handleResolve(item, "skip")}
                    >
                      <Trash2 className="mr-1 h-3.5 w-3.5" />
                      {t("triageReview.actions.skip")}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
