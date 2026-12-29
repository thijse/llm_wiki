/**
 * A card in the maintenance settings about the background worker, the separate process that runs long jobs
 * such as ingest and plugins. It shows the worker's state, versions and last error, and updates live.
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Cpu } from "lucide-react"
import { Button } from "@/components/ui/button"
import { onWorkerStatus, workerRestart, workerStatus, type WorkerStatus } from "@/commands/worker"

/** Shows how the background worker is doing, with a button to restart it. */
export function BackgroundWorkerCard() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<WorkerStatus | null>(null)

  useEffect(() => {
    let alive = true
    let unlisten: (() => void) | undefined
    workerStatus()
      .then((s) => alive && setStatus(s))
      .catch(() => alive && setStatus(null))
    onWorkerStatus((s) => setStatus(s))
      .then((fn) => {
        if (alive) unlisten = fn
        else fn()
      })
      .catch(() => {})
    return () => {
      alive = false
      unlisten?.()
    }
  }, [])

  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
      <div className="flex items-center gap-2">
        <Cpu className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">{t("settings.sections.maintenance.worker.title")}</h3>
      </div>
      <p className="text-xs text-muted-foreground">{t("settings.sections.maintenance.worker.description")}</p>
      {status && (
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>
            {t(`settings.sections.maintenance.worker.state.${status.state}`)}
            {status.workerVersion ? ` · ${status.workerVersion}` : ""}
            {status.nodeVersion ? ` · Node ${status.nodeVersion}` : ""}
            {status.lastError ? ` · ${status.lastError}` : ""}
            {status.nextRetryAtMs
              ? ` · ${t("settings.sections.maintenance.worker.nextTry", { time: new Date(status.nextRetryAtMs).toLocaleTimeString() })}`
              : ""}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              workerRestart().catch((err: unknown) => console.error("[Worker] Restart failed:", err))
            }}
          >
            {t("settings.sections.maintenance.worker.restart")}
          </Button>
        </div>
      )}
    </div>
  )
}
