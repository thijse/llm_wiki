/**
 * The history button in the top corner of a page preview. It opens a panel over the page with two tabs:
 * the recorded changes to the file (who changed it, how and why) and the saved earlier versions.
 *
 * For a saved version the user can see how it differs from the current text and restore it.
 */
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Clock3, RotateCcw, X } from "lucide-react"
import { getChangeRecords, type ChangeRecord } from "@/commands/change-records"
import { listFileHistory, restoreFileHistory, type FileHistoryEntry } from "@/commands/fs"
import { summarizeAgentFileChange } from "@/lib/agent-file-activity"
import { useWikiStore } from "@/stores/wiki-store"

/** Draws the history button and, once clicked, loads and shows the file's change records and saved versions. */
export function FileHistoryButton({ filePath, currentContent }: { filePath: string; currentContent: string }) {
  const { t } = useTranslation()
  const project = useWikiStore((state) => state.project)
  const openFileInPreview = useWikiStore((state) => state.openFileInPreview)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<"changes" | "versions">("changes")
  const [entries, setEntries] = useState<FileHistoryEntry[]>([])
  const [changes, setChanges] = useState<ChangeRecord[]>([])
  const [selected, setSelected] = useState<FileHistoryEntry | null>(null)
  const [loading, setLoading] = useState(false)
  if (!project) return null

  const show = async () => {
    setOpen(true)
    setLoading(true)
    try {
      const [historyEntries, changeRecords] = await Promise.all([
        listFileHistory(project.path, filePath),
        getChangeRecords(project.path, filePath).catch(() => []),
      ])
      setEntries(historyEntries)
      setChanges(changeRecords)
    } finally {
      setLoading(false)
    }
  }
  const diff = selected ? summarizeAgentFileChange({
    id: selected.id, path: filePath, tool: selected.tool,
    beforeContent: selected.content, afterContent: currentContent,
  }).diff : ""

  return <>
    <button type="button" onClick={() => void show()} className="absolute right-3 top-3 z-20 rounded-md border bg-background/90 p-1.5 text-muted-foreground shadow-sm hover:text-foreground" title={t("preview.history")}><Clock3 className="h-4 w-4" /></button>
    {open && <div className="absolute inset-0 z-40 flex bg-background">
      <aside className="flex w-80 shrink-0 flex-col border-r p-3">
        <div className="mb-2 flex items-center justify-between"><strong className="text-sm">{t("preview.history")}</strong><button type="button" onClick={() => setOpen(false)}><X className="h-4 w-4" /></button></div>
        <div className="mb-2 flex gap-1 rounded-md bg-muted p-0.5 text-xs">
          <button type="button" onClick={() => setTab("changes")} className={`flex-1 rounded py-1 ${tab === "changes" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}>{t("preview.historyChangesTab")}</button>
          <button type="button" onClick={() => setTab("versions")} className={`flex-1 rounded py-1 ${tab === "versions" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}>{t("preview.historyVersionsTab")}</button>
        </div>
        <div className="flex-1 space-y-1.5 overflow-auto">
          {loading && <p className="text-xs text-muted-foreground">{t("preview.historyLoading")}</p>}
          {!loading && tab === "changes" && changes.length === 0 && <p className="text-xs text-muted-foreground">{t("preview.historyChangesEmpty")}</p>}
          {!loading && tab === "changes" && changes.map((rec, idx) => <div key={`${rec.time}-${idx}`} className="rounded border px-2 py-2 text-xs">
            <div className="flex items-center justify-between gap-2 font-medium">
              <span className="truncate">{rec.author}</span>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{rec.action}</span>
            </div>
            {rec.activity && rec.activity !== rec.author && <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
              {t(`activityPage.activities.${rec.activity}.name`, { defaultValue: rec.activity })}
            </p>}
            {rec.reason && <p className="mt-1 text-[11px] text-foreground/90">{rec.reason}</p>}
            {rec.evidence && rec.evidence.length > 0 && <p className="mt-1 truncate text-[10px] text-muted-foreground">{rec.evidence.join(", ")}</p>}
            <div className="mt-1 text-[10px] text-muted-foreground">{new Date(rec.time).toLocaleString()}</div>
          </div>)}
          {!loading && tab === "versions" && entries.length === 0 && <p className="text-xs text-muted-foreground">{t("preview.historyEmpty")}</p>}
          {!loading && tab === "versions" && entries.map((entry) => <button key={entry.id} type="button" onClick={() => setSelected(entry)} className={`w-full rounded border px-2 py-2 text-left text-xs ${selected?.id === entry.id ? "border-primary bg-primary/5" : "border-transparent hover:bg-muted"}`}>
            <div className="font-medium">{entry.author} · {entry.tool}</div>
            <div className="mt-1 text-[10px] text-muted-foreground">{new Date(entry.timestamp).toLocaleString()}</div>
          </button>)}
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-auto p-4">
        {selected ? <><div className="mb-3 flex justify-end"><button type="button" className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted" onClick={async () => {
          const content = await restoreFileHistory(project.path, filePath, selected.id)
          openFileInPreview(filePath, content)
          setOpen(false)
        }}><RotateCcw className="h-3.5 w-3.5" />{t("preview.historyRestore")}</button></div><pre className="whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 font-mono text-xs">{diff}</pre></> : <div className="grid h-full place-items-center text-sm text-muted-foreground">{t("preview.historySelect")}</div>}
      </main>
    </div>}
  </>
}
