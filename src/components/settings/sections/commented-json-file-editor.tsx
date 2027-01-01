/**
 * A folding text editor in the settings for a settings file on disk, usually JSON that may contain comments.
 * The user can edit the file, reload it, restore the default text and save. Before saving, the JSON is checked and a syntax error is shown.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, ChevronRight, FileCode2, HelpCircle, Maximize2, RefreshCw, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { parseCommentedJson } from "@/lib/commented-json"
import { PromptEditorDialog } from "./prompt-editor-dialog"

export interface CommentedJsonFileEditorProps {
  title: string
  filePathLabel: string
  description?: string
  hoverHelp: string
  disabled?: boolean
  defaultOpen?: boolean
  /** When true, skip JSON syntax validation (for plain text rule files such as exclude.txt). */
  rawTextMode?: boolean
  /** The file is Markdown for the AI: offer the large editor with toolbar and preview. */
  markdown?: boolean
  loadFile: () => Promise<{ text: string; defaultText: string }>
  saveFile: (text: string) => Promise<{ text: string }>
  onSaved?: () => void
}

/** Loads the file when opened and saves the edited text through the functions the caller passes in. */
export function CommentedJsonFileEditor({
  title,
  filePathLabel,
  description,
  hoverHelp,
  disabled = false,
  defaultOpen = false,
  rawTextMode = false,
  markdown = false,
  loadFile,
  saveFile,
  onSaved,
}: CommentedJsonFileEditorProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(defaultOpen)
  const [bigEditorOpen, setBigEditorOpen] = useState(false)
  const [text, setText] = useState("")
  const [defaultText, setDefaultText] = useState("")
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (disabled) return
    setLoading(true)
    setError(null)
    try {
      const loaded = await loadFile()
      setText(loaded.text)
      setDefaultText(loaded.defaultText)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [disabled, loadFile])

  useEffect(() => {
    if (!open || disabled) return
    let active = true
    loadFile()
      .then((loaded) => {
        if (!active) return
        setText(loaded.text)
        setDefaultText(loaded.defaultText)
        setError(null)
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      active = false
    }
  }, [open, disabled, loadFile])

  const handleSave = () => {
    if (disabled) return
    setError(null)
    setSavedTick(false)
    if (!rawTextMode) {
      try {
        parseCommentedJson(text)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        setError(t("settings.sections.plugins.managedFileSyntaxError", { message: msg }))
        return
      }
    }
    setSaving(true)
    saveFile(text)
      .then((res) => {
        setText(res.text)
        setSavedTick(true)
        setTimeout(() => setSavedTick(false), 2000)
        onSaved?.()
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false))
  }

  return (
    <TooltipProvider delay={200}>
      <div className="rounded-md border bg-background/80">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => setOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-left text-sm font-medium hover:text-foreground disabled:opacity-50"
            >
              {open ? (
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
              )}
              <FileCode2 className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{title}</span>
            </button>
            <Tooltip>
              <TooltipTrigger className="inline-flex cursor-help items-center text-muted-foreground">
                <HelpCircle className="h-3.5 w-3.5 shrink-0" />
              </TooltipTrigger>
              <TooltipContent side="top" align="start" className="max-w-sm whitespace-normal leading-relaxed">
                {hoverHelp}
              </TooltipContent>
            </Tooltip>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {filePathLabel}
            </span>
          </div>

          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => setOpen((prev) => !prev)}
          >
            {open
              ? t("settings.sections.plugins.hideFileEditor")
              : t("settings.sections.plugins.editFileButton")}
          </Button>
        </div>

        {description && !open && (
          <p className="px-3 pb-2.5 text-xs text-muted-foreground">{description}</p>
        )}

        {open && (
          <div className="space-y-2.5 border-t px-3 py-3">
            {description && <p className="text-xs text-muted-foreground">{description}</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="text-xs text-muted-foreground">
                {t("settings.sections.plugins.managedFileCommentNote")}
              </Label>
              <div className="flex items-center gap-1.5">
                {markdown && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled || loading || saving}
                    onClick={() => setBigEditorOpen(true)}
                  >
                    <Maximize2 className="mr-1 h-3 w-3" />
                    {t("settings.sections.plugins.promptEditorOpen")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled || loading || saving}
                  onClick={() => {
                    refresh().catch(() => undefined)
                  }}
                >
                  <RefreshCw className="mr-1 h-3 w-3" />
                  {t("settings.sections.plugins.reload")}
                </Button>
                {defaultText && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled || loading || saving}
                    onClick={() => {
                      setText(defaultText)
                      setError(null)
                    }}
                  >
                    <RotateCcw className="mr-1 h-3 w-3" />
                    {t("settings.sections.plugins.restoreDefaultPrompt")}
                  </Button>
                )}
              </div>
            </div>

            <textarea
              rows={14}
              disabled={disabled || loading}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              className="w-full rounded-md border bg-background p-2.5 font-mono text-xs leading-relaxed"
            />

            {error && <p className="text-xs text-destructive">{error}</p>}

            <div className="flex items-center justify-end gap-3">
              {savedTick && (
                <span className="text-xs text-emerald-600">{t("settings.savedTick")}</span>
              )}
              <Button size="sm" disabled={disabled || loading || saving} onClick={handleSave}>
                {t("settings.sections.plugins.saveManagedFile")}
              </Button>
            </div>
          </div>
        )}
        {markdown && (
          <PromptEditorDialog
            open={bigEditorOpen}
            onOpenChange={setBigEditorOpen}
            title={title}
            description={description}
            value={text}
            placeholders={false}
            saveLabel={t("settings.sections.plugins.saveManagedFile")}
            onSave={async (next) => {
              const res = await saveFile(next)
              setText(res.text)
              onSaved?.()
            }}
          />
        )}
      </div>
    </TooltipProvider>
  )
}
