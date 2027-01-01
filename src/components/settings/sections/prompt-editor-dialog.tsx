/**
 * A large editor for prompts and other Markdown instructions for the AI, opened from a short summary field.
 * The dialog can be resized by its corner; inside, the user can drag the borders between the text, a live preview
 * with the placeholders filled in, and the list of placeholders that can be inserted, each with its current sample
 * text. A toolbar and keyboard shortcuts add Markdown, and unknown placeholders are pointed out before saving.
 * "Try it" sends the text being edited with a sample to the model, and the shared parts of the triage prompts
 * (owner, HR rule, notes) can be edited from their insert.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  Bold,
  Code,
  Heading2,
  Italic,
  Link,
  List,
  ListOrdered,
  Maximize2,
  Minus,
  Pencil,
  Play,
  Quote,
  RotateCcw,
  SquareCode,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { insertText, toggleLinePrefix, wrapSelection, type TextEdit } from "@/lib/markdown-edit"
import type { ModelRole } from "@/lib/llm-task-routing"
import {
  loadPromptPlaceholderSamples,
  PROMPT_PLACEHOLDERS,
  remarkPromptPlaceholders,
  SHARED_PROMPT_PARTS,
} from "@/lib/prompt-placeholders"
import { isTriagePrompt, tryPrompt, type PromptTryResult } from "@/lib/prompt-try"
import { validatePromptPlaceholders } from "@/lib/plugins/manifest"
import { loadTriagePromptParts, saveTriagePromptPart, type TriageMode } from "@/lib/triage-prompts"
import { useAppDialog } from "@/stores/app-dialog-store"

interface ToolbarAction {
  key: string
  icon: LucideIcon
  shortcut?: string
  apply: (text: string, start: number, end: number) => TextEdit
}

const TOOLBAR: readonly (ToolbarAction | "|")[] = [
  { key: "heading", icon: Heading2, apply: (t, s, e) => toggleLinePrefix(t, s, e, "## ") },
  { key: "bold", icon: Bold, shortcut: "b", apply: (t, s, e) => wrapSelection(t, s, e, "**", "**", "bold text") },
  { key: "italic", icon: Italic, shortcut: "i", apply: (t, s, e) => wrapSelection(t, s, e, "*", "*", "italic text") },
  { key: "code", icon: Code, shortcut: "e", apply: (t, s, e) => wrapSelection(t, s, e, "`", "`", "code") },
  "|",
  { key: "bullets", icon: List, apply: (t, s, e) => toggleLinePrefix(t, s, e, "- ") },
  { key: "numbers", icon: ListOrdered, apply: (t, s, e) => toggleLinePrefix(t, s, e, (i) => `${i + 1}. `) },
  { key: "quote", icon: Quote, apply: (t, s, e) => toggleLinePrefix(t, s, e, "> ") },
  { key: "codeBlock", icon: SquareCode, apply: (t, s, e) => wrapSelection(t, s, e, "```\n", "\n```", "code") },
  { key: "link", icon: Link, shortcut: "k", apply: (t, s, e) => wrapSelection(t, s, e, "[", "](https://)", "link text") },
  { key: "rule", icon: Minus, apply: (t, _s, e) => insertText(t, e, e, "\n\n---\n\n") },
]

export interface PromptEditorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  value: string
  /** The built-in text; when set, the user can load it back into the editor. */
  defaultValue?: string
  /** False for Markdown that is not a prompt template, such as purpose.md: no placeholder list or checks. */
  placeholders?: boolean
  projectPath?: string
  /** Label of the button that keeps the text, for example "Save" or "Use this text". */
  saveLabel: string
  /** Keeps the text; a rejected promise shows its message and leaves the dialog open. */
  onSave: (text: string) => Promise<void> | void
  /** The model role the prompt runs with; with a project, it turns on "Try it" (not for vision prompts). */
  role?: ModelRole
  /** Called after a shared prompt part was saved, so callers can show the new text. */
  onSharedPartSaved?: () => void
}

/** The editor dialog; it starts from `value` every time it opens. */
export function PromptEditorDialog({
  open,
  onOpenChange,
  title,
  description,
  value,
  defaultValue,
  placeholders = true,
  projectPath,
  saveLabel,
  onSave,
  role,
  onSharedPartSaved,
}: PromptEditorDialogProps) {
  const { t } = useTranslation()
  const appDialog = useAppDialog()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(value)
  const [samples, setSamples] = useState<Record<string, string>>({})
  const [samplesVersion, setSamplesVersion] = useState(0)
  const [mode, setMode] = useState<TriageMode>("value")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [wasOpen, setWasOpen] = useState(false)
  const [tryOpen, setTryOpen] = useState(false)
  const [trySample, setTrySample] = useState("")
  const [tryRunning, setTryRunning] = useState(false)
  const [tryResult, setTryResult] = useState<PromptTryResult | null>(null)
  const [tryError, setTryError] = useState<string | null>(null)
  const [partEditing, setPartEditing] = useState<string | null>(null)
  const [partText, setPartText] = useState("")
  const tryAbort = useRef<AbortController | null>(null)

  // Start from the current value each time the dialog opens (state adjusted during render, not in an effect).
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setText(value)
      setError(null)
      setTryResult(null)
      setTryError(null)
      setPartEditing(null)
    }
  }

  useEffect(() => {
    if (!open || !placeholders) return
    let active = true
    loadPromptPlaceholderSamples(projectPath, mode)
      .then((loaded) => {
        if (active) setSamples(loaded)
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      active = false
    }
  }, [open, placeholders, projectPath, mode, samplesVersion])

  useEffect(() => () => tryAbort.current?.abort(), [])

  const triage = placeholders && isTriagePrompt(text)
  const canTry = Boolean(projectPath) && role !== undefined && role !== "vision"

  /** Sends the text being edited with the sample to the model and shows the answer. */
  const runTry = () => {
    if (!projectPath) return
    tryAbort.current?.abort()
    const controller = new AbortController()
    tryAbort.current = controller
    setTryRunning(true)
    setTryError(null)
    setTryResult(null)
    tryPrompt({ projectPath, promptText: text, sample: trySample, role, mode, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setTryResult(result)
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setTryError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (tryAbort.current === controller) setTryRunning(false)
      })
  }

  /** Opens the small editor for one shared part, starting from its saved text. */
  const editPart = (name: string) => {
    if (!projectPath) return
    loadTriagePromptParts(projectPath)
      .then((parts) => {
        setPartText(parts[SHARED_PROMPT_PARTS[name]])
        setPartEditing(name)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const savePart = () => {
    if (!projectPath || !partEditing) return
    saveTriagePromptPart(projectPath, SHARED_PROMPT_PARTS[partEditing], partText)
      .then(() => {
        setPartEditing(null)
        setSamplesVersion((v) => v + 1)
        onSharedPartSaved?.()
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const unknown = placeholders ? validatePromptPlaceholders(text) : []
  const remarkPlugins = useMemo(
    () => (placeholders
      ? [remarkGfm, remarkPromptPlaceholders(samples, t("settings.sections.plugins.promptEditorEmptyValue"))]
      : [remarkGfm]),
    [placeholders, samples, t],
  )

  /** Applies an edit from the toolbar or an insert, then restores the selection in the text box. */
  const applyEdit = (edit: (text: string, start: number, end: number) => TextEdit) => {
    const area = textareaRef.current
    if (!area) return
    const result = edit(area.value, area.selectionStart, area.selectionEnd)
    setText(result.text)
    requestAnimationFrame(() => {
      area.focus()
      area.setSelectionRange(result.start, result.end)
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === "s") {
      event.preventDefault()
      handleSave()
      return
    }
    const action = TOOLBAR.find((item): item is ToolbarAction => item !== "|" && item.shortcut === key)
    if (!action) return
    event.preventDefault()
    applyEdit(action.apply)
  }

  const handleSave = () => {
    setSaving(true)
    setError(null)
    Promise.resolve(onSave(text))
      .then(() => onOpenChange(false))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false))
  }

  /** Asks before throwing away changes when the dialog is closed another way than saving. */
  const handleOpenChange = (next: boolean) => {
    if (next || text === value) {
      onOpenChange(next)
      return
    }
    appDialog
      .confirm({
        message: t("settings.sections.plugins.promptEditorDiscard"),
        confirmLabel: t("settings.sections.plugins.promptEditorDiscardConfirm"),
      })
      .then((discard) => {
        if (discard) onOpenChange(false)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="top-[4vh] left-[4vw] flex h-[88vh] min-h-[22rem] w-[92vw] min-w-[36rem] max-w-[96vw] translate-x-0 translate-y-0 resize flex-col overflow-hidden sm:max-w-[96vw] data-open:zoom-in-100 data-closed:zoom-out-100"
      >
        <DialogHeader className="pr-8">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>

        <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1 rounded-md border">
          <ResizablePanel defaultSize="40%" minSize="20%" className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center gap-0.5 border-b bg-muted/30 px-1.5 py-1" role="toolbar">
              {TOOLBAR.map((item, index) =>
                item === "|" ? (
                  <span key={`sep-${index}`} className="mx-1 h-4 w-px bg-border" />
                ) : (
                  <Button
                    key={item.key}
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    title={t(`settings.sections.plugins.promptTool_${item.key}`)
                      + (item.shortcut ? ` (Ctrl+${item.shortcut.toUpperCase()})` : "")}
                    aria-label={t(`settings.sections.plugins.promptTool_${item.key}`)}
                    onClick={() => applyEdit(item.apply)}
                  >
                    <item.icon className="h-3.5 w-3.5" />
                  </Button>
                ),
              )}
            </div>
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleKeyDown}
              spellCheck={false}
              aria-label={title}
              className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-xs leading-relaxed outline-none"
            />
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel defaultSize={placeholders ? "35%" : "60%"} minSize="15%" className="flex min-w-0 flex-col">
            <p className="border-b bg-muted/30 px-3 py-1.5 text-xs font-medium text-muted-foreground">
              {t(placeholders
                ? "settings.sections.plugins.promptEditorPreviewFilled"
                : "settings.sections.plugins.promptEditorPreview")}
            </p>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {text.trim() ? (
                <div className="prose prose-sm max-w-none dark:prose-invert">
                  <ReactMarkdown remarkPlugins={remarkPlugins}>{text}</ReactMarkdown>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t("settings.sections.plugins.promptEditorNothing")}</p>
              )}
            </div>
          </ResizablePanel>
          {placeholders && (
            <>
              <ResizableHandle withHandle />
              <ResizablePanel defaultSize="25%" minSize="12%" className="flex min-w-0 flex-col">
                <p className="border-b bg-muted/30 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                  {t("settings.sections.plugins.promptEditorInsert")}
                </p>
                <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
                  {(["run", "triage"] as const).map((group) => (
                    <div key={group} className="space-y-1">
                      <p className="px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {t(`settings.sections.plugins.promptGroup_${group}`)}
                      </p>
                      {PROMPT_PLACEHOLDERS.filter((p) => p.group === group).map((placeholder) => (
                        <div key={placeholder.name} className="rounded-md border text-xs">
                          <button
                            type="button"
                            onClick={() => applyEdit((v, s, e) => insertText(v, s, e, `{{${placeholder.name}}}`))}
                            className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-muted"
                          >
                            <span className="font-mono font-medium">{`{{${placeholder.name}}}`}</span>
                            <span className="mt-0.5 block text-muted-foreground">
                              {t(`settings.sections.plugins.promptPlaceholder_${placeholder.name}`)}
                            </span>
                            {partEditing !== placeholder.name && (
                              <span className="mt-1 line-clamp-3 block whitespace-pre-wrap rounded bg-muted/60 px-1.5 py-1 font-mono text-[10px] text-foreground/80">
                                {samples[placeholder.name] || t("settings.sections.plugins.promptEditorEmptyValue")}
                              </span>
                            )}
                          </button>
                          {projectPath && placeholder.name in SHARED_PROMPT_PARTS && (
                            partEditing === placeholder.name ? (
                              <div className="space-y-1 px-2 pb-2">
                                <textarea
                                  value={partText}
                                  onChange={(e) => setPartText(e.target.value)}
                                  rows={4}
                                  aria-label={`{{${placeholder.name}}}`}
                                  className="w-full resize-y rounded border bg-background p-1.5 font-mono text-[11px]"
                                />
                                <p className="text-[10px] text-muted-foreground">
                                  {t("settings.sections.plugins.promptSharedPartHint")}
                                </p>
                                <div className="flex justify-end gap-1">
                                  <Button size="sm" variant="ghost" onClick={() => setPartEditing(null)}>
                                    {t("settings.sections.plugins.promptEditorCancel")}
                                  </Button>
                                  <Button size="sm" onClick={savePart}>
                                    {t("settings.sections.plugins.promptSharedPartSave")}
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => editPart(placeholder.name)}
                                className="flex w-full items-center gap-1 border-t px-2 py-1 text-left text-[11px] text-primary hover:bg-muted"
                              >
                                <Pencil className="h-3 w-3" />
                                {t("settings.sections.plugins.promptSharedPartEdit")}
                              </button>
                            )
                          )}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>

        {triage && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">{t("settings.sections.plugins.promptTriageMode")}</span>
            {(["value", "scope-only"] as const).map((option) => (
              <label key={option} className="inline-flex items-center gap-1">
                <input type="radio" name="triage-mode" checked={mode === option} onChange={() => setMode(option)} />
                {t(option === "value" ? "settings.sections.plugins.promptTriageModeValue" : "settings.sections.plugins.promptTriageModeScope")}
              </label>
            ))}
          </div>
        )}

        {canTry && (
          <div className="rounded-md border">
            <button
              type="button"
              onClick={() => setTryOpen((prev) => !prev)}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs font-medium hover:bg-muted"
            >
              <Play className="h-3.5 w-3.5" />
              {t("settings.sections.plugins.promptTryHeading", { role })}
            </button>
            {tryOpen && (
              <div className="grid gap-2 border-t p-2 md:grid-cols-2">
                <div className="space-y-1.5">
                  <textarea
                    value={trySample}
                    onChange={(e) => setTrySample(e.target.value)}
                    rows={6}
                    placeholder={t(triage
                      ? "settings.sections.plugins.promptTrySampleTriage"
                      : "settings.sections.plugins.promptTrySample")}
                    aria-label={t("settings.sections.plugins.promptTrySampleLabel")}
                    className="w-full resize-y rounded border bg-background p-2 font-mono text-xs"
                  />
                  <div className="flex items-center gap-2">
                    <Button size="sm" disabled={tryRunning || !trySample.trim() || !text.trim()} onClick={runTry}>
                      <Play className="mr-1 h-3 w-3" />
                      {t(tryRunning ? "settings.sections.plugins.promptTryRunning" : "settings.sections.plugins.promptTryRun")}
                    </Button>
                    <span className="text-[11px] text-muted-foreground">{t("settings.sections.plugins.promptTryNote")}</span>
                  </div>
                </div>
                <div className="max-h-56 min-w-0 space-y-1.5 overflow-y-auto text-xs">
                  {tryError && <p className="text-destructive">{tryError}</p>}
                  {tryResult && (
                    <>
                      <p className="text-[11px] text-muted-foreground">
                        {t("settings.sections.plugins.promptTryAnswer", { model: tryResult.model })}
                      </p>
                      <pre className="whitespace-pre-wrap rounded bg-muted/60 p-2 font-mono text-[11px]">{tryResult.answer}</pre>
                      <details>
                        <summary className="cursor-pointer text-[11px] text-muted-foreground">
                          {t("settings.sections.plugins.promptTrySent")}
                        </summary>
                        <pre className="mt-1 whitespace-pre-wrap rounded border p-2 font-mono text-[10px]">
                          {`${tryResult.systemPrompt}\n\n---\n\n${tryResult.userPrompt}`}
                        </pre>
                      </details>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {unknown.length > 0 && (
          <p className="text-xs text-destructive">
            {t("settings.sections.plugins.promptEditorUnknown", {
              names: unknown.map((name) => `{{${name}}}`).join(", "),
            })}
          </p>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {defaultValue !== undefined && (
              <Button
                size="sm"
                variant="ghost"
                disabled={text === defaultValue}
                onClick={() => setText(defaultValue)}
              >
                <RotateCcw className="mr-1 h-3 w-3" />
                {t("settings.sections.plugins.restoreDefaultPrompt")}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">{t("settings.sections.plugins.promptEditorResizeHint")}</span>
            <Button size="sm" variant="outline" onClick={() => handleOpenChange(false)}>
              {t("settings.sections.plugins.promptEditorCancel")}
            </Button>
            <Button size="sm" disabled={saving || text === value} onClick={handleSave}>
              {saveLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * A short, read-only view of a prompt with a button that opens the editor dialog. Used in the settings instead of
 * a small text box.
 */
export function PromptField({
  value,
  defaultValue,
  ...dialogProps
}: Omit<PromptEditorDialogProps, "open" | "onOpenChange" | "value" | "defaultValue"> & {
  value: string
  defaultValue?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const edited = defaultValue !== undefined && value.trim() !== defaultValue.trim()
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group block w-full rounded-md border bg-background p-2 text-left hover:border-primary/40"
      >
        <span className="line-clamp-4 whitespace-pre-wrap font-mono text-xs text-muted-foreground">
          {value.trim() || t("settings.sections.plugins.promptEditorNothing")}
        </span>
        <span className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
          <span className="text-muted-foreground">
            {edited ? t("settings.sections.plugins.promptEditorEdited") : ""}
          </span>
          <span className="inline-flex items-center gap-1 font-medium text-primary group-hover:underline">
            <Maximize2 className="h-3 w-3" />
            {t("settings.sections.plugins.promptEditorOpen")}
          </span>
        </span>
      </button>
      <PromptEditorDialog
        {...dialogProps}
        open={open}
        onOpenChange={setOpen}
        value={value}
        defaultValue={defaultValue}
      />
    </>
  )
}
