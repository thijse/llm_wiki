import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Cpu } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { onWorkerStatus, workerRestart, workerStatus, type WorkerStatus } from "@/commands/worker"
import { loadBackgroundWorkerConfig, saveBackgroundWorkerConfig } from "@/lib/project-store"

/** Turns the background worker on or off (after a restart) and shows how it is doing. */
export function BackgroundWorkerCard() {
  const { t } = useTranslation()
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [status, setStatus] = useState<WorkerStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    let unlisten: (() => void) | undefined
    loadBackgroundWorkerConfig()
      .then((config) => alive && setEnabled(config.enabled))
      .catch(() => alive && setEnabled(false))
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

  const toggle = async () => {
    if (enabled === null) return
    setBusy(true)
    try {
      await saveBackgroundWorkerConfig({ enabled: !enabled })
      setEnabled(!enabled)
    } finally {
      setBusy(false)
    }
  }

  const running = status?.enabled === true
  const restartNeeded = enabled !== null && status !== null && enabled !== status.enabled

  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
      <div className="flex items-center gap-2">
        <Cpu className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">{t("settings.sections.maintenance.worker.title")}</h3>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label htmlFor="background-worker-enabled">{t("settings.sections.maintenance.worker.enabled")}</Label>
          <p className="mt-1 text-xs text-muted-foreground">{t("settings.sections.maintenance.worker.enabledHint")}</p>
        </div>
        <button
          id="background-worker-enabled"
          type="button"
          role="switch"
          aria-checked={enabled === true}
          disabled={enabled === null || busy}
          onClick={() => {
            toggle().catch((err: unknown) => console.error("[Worker] Failed to save the setting:", err))
          }}
          className={`relative h-6 w-11 shrink-0 rounded-full border transition-colors disabled:opacity-50 ${enabled ? "border-primary bg-primary" : "border-border bg-muted"}`}
        >
          <span className={`absolute top-0.5 h-[18px] w-[18px] rounded-full bg-background shadow-sm transition-transform ${enabled ? "left-[22px]" : "left-0.5"}`} />
        </button>
      </div>
      {restartNeeded && (
        <p className="text-xs text-amber-600 dark:text-amber-400">{t("settings.sections.maintenance.worker.restartNeeded")}</p>
      )}
      {running && status && (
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
