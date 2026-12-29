/**
 * A plugin setting that holds a list of folders. The user adds folders by typing a path or picking one in
 * the folder dialog, changes or removes them, and chooses per folder whether its subfolders are included.
 */
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { FolderPlus, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { pickFolderDialog } from "@/commands/dialog"
import type { PluginFolderListEntry } from "@/lib/plugins/manifest"
import { isRecord } from "@/rpc/params"

/** Turns a saved value into a folder list; plain path strings become folders without their subfolders. */
export function normalizeFolderListValue(value: unknown): PluginFolderListEntry[] {
  if (!Array.isArray(value)) return []
  const out: PluginFolderListEntry[] = []
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) out.push({ path: item.trim(), includeSubdirs: false })
    } else if (isRecord(item) && typeof item.path === "string") {
      out.push({
        path: item.path,
        includeSubdirs: item.includeSubdirs === true,
      })
    }
  }
  return out
}

/** Draws the folder list with its controls; a folder already in the list is not added twice. */
export function FolderListFieldInput({
  dialogTitle,
  value,
  onChange,
}: {
  dialogTitle: string
  value: unknown
  onChange: (next: PluginFolderListEntry[]) => void
}) {
  const { t } = useTranslation()
  const entries = normalizeFolderListValue(value)
  const [draftPath, setDraftPath] = useState("")

  const addEntry = (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    const key = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    const already = entries.some(
      (e) => e.path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === key,
    )
    if (already) return
    onChange([...entries, { path: trimmed, includeSubdirs: false }])
  }

  const handleBrowseNew = () => {
    pickFolderDialog(dialogTitle)
      .then((picked) => {
        if (picked) addEntry(picked)
      })
      .catch((err: unknown) => console.error("[Plugins] folder picker failed:", err))
  }

  const handleBrowseExisting = (index: number) => {
    pickFolderDialog(dialogTitle)
      .then((picked) => {
        if (!picked) return
        onChange(entries.map((entry, i) => (i === index ? { ...entry, path: picked } : entry)))
      })
      .catch((err: unknown) => console.error("[Plugins] folder picker failed:", err))
  }

  const handleAddDraft = () => {
    if (!draftPath.trim()) return
    addEntry(draftPath)
    setDraftPath("")
  }

  return (
    <div className="space-y-2 rounded-md border bg-muted/15 p-2.5">
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("settings.sections.plugins.folderListEmpty")}</p>
      ) : (
        <div className="space-y-2">
          {entries.map((entry, index) => (
            <div
              key={`${index}-${entry.path}`}
              className="space-y-1.5 rounded-md border bg-background p-2"
            >
              <div className="flex items-center gap-1.5">
                <Input
                  value={entry.path}
                  onChange={(e) => {
                    const nextPath = e.target.value
                    onChange(
                      entries.map((item, i) =>
                        i === index ? { ...item, path: nextPath } : item,
                      ),
                    )
                  }}
                  className="h-8 text-xs font-mono"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 px-2.5 text-xs"
                  onClick={() => handleBrowseExisting(index)}
                >
                  {t("settings.sections.plugins.browseFolder")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 shrink-0 px-2 text-muted-foreground hover:text-destructive"
                  title={t("settings.sections.plugins.removeFolder")}
                  onClick={() => onChange(entries.filter((_, i) => i !== index))}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={entry.includeSubdirs}
                  onChange={(e) => {
                    const checked = e.target.checked
                    onChange(
                      entries.map((item, i) =>
                        i === index ? { ...item, includeSubdirs: checked } : item,
                      ),
                    )
                  }}
                  className="h-3.5 w-3.5 rounded border"
                />
                <span>{t("settings.sections.plugins.includeSubdirs")}</span>
              </label>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <Input
          value={draftPath}
          onChange={(e) => setDraftPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              handleAddDraft()
            }
          }}
          placeholder={t("settings.sections.plugins.addPathPlaceholder")}
          className="h-8 min-w-[12rem] flex-1 text-xs font-mono"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!draftPath.trim()}
          onClick={handleAddDraft}
          className="h-8 px-2.5 text-xs"
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          {t("settings.sections.plugins.addPathButton")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={handleBrowseNew}
          className="h-8 px-2.5 text-xs"
        >
          <FolderPlus className="mr-1 h-3.5 w-3.5" />
          {t("settings.sections.plugins.addFolder")}
        </Button>
      </div>
    </div>
  )
}
