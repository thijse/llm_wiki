/**
 * The Suggestions tab of the Review page. Plugins can propose entries for their own editable files, such as a
 * mail rule after the same kind of routine mail came in several times. This tab lists those proposals with the
 * examples that led to them; the user accepts one (it is added to the plugin's file) or dismisses it.
 *
 * `useManagedFileSuggestions` loads the proposals of every enabled plugin, so the Review page can hide the tab
 * when there is nothing to review.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  listInstalledPlugins,
  readPluginManagedFile,
  runInstalledPlugin,
  savePluginManagedFile,
  subscribePluginChanges,
} from "@/lib/plugin-client"
import { useAppDialog } from "@/stores/app-dialog-store"
import { isPluginEnabledForProject, type PluginManagedFileSpec } from "@/lib/plugins/manifest"
import {
  parseSuggestions,
  withAcceptedEntry,
  withoutSuggestion,
  type ManagedFileSuggestion,
} from "@/lib/managed-file-suggestions"

/** The suggestions of one plugin's suggestions file. */
export interface SuggestionGroup {
  pluginId: string
  pluginName: string
  spec: PluginManagedFileSpec
  targetTitle: string
  suggestions: ManagedFileSuggestion[]
}

/** A plugin command that applies accepted rules to items imported earlier. */
export interface ApplyTarget {
  pluginId: string
  pluginName: string
  command: string
  targetTitle: string
}

/** Loads every enabled plugin's suggestions for the project, and reloads when plugins change. */
export function useManagedFileSuggestions(projectPath: string | undefined) {
  const [groups, setGroups] = useState<SuggestionGroup[]>([])
  const [applyTargets, setApplyTargets] = useState<ApplyTarget[]>([])

  const refresh = useCallback(async () => {
    if (!projectPath) {
      setGroups([])
      setApplyTargets([])
      return
    }
    const plugins = await listInstalledPlugins()
    const next: SuggestionGroup[] = []
    const targets: ApplyTarget[] = []
    for (const plugin of plugins) {
      if (!isPluginEnabledForProject(plugin, projectPath)) continue
      const files = plugin.manifest.managedFiles ?? []
      for (const spec of files) {
        if (!spec.suggestsFor) continue
        if (spec.suggestsFor.applyCommand) {
          targets.push({
            pluginId: plugin.manifest.id,
            pluginName: plugin.manifest.name,
            command: spec.suggestsFor.applyCommand,
            targetTitle: files.find((f) => f.id === spec.suggestsFor?.file)?.title ?? spec.suggestsFor.file,
          })
        }
        const snapshot = await readPluginManagedFile(plugin.manifest.id, spec.id, projectPath)
        const suggestions = snapshot.exists ? parseSuggestions(snapshot.data) : []
        if (suggestions.length === 0) continue
        const target = files.find((f) => f.id === spec.suggestsFor?.file)
        next.push({
          pluginId: plugin.manifest.id,
          pluginName: plugin.manifest.name,
          spec,
          targetTitle: target?.title ?? spec.suggestsFor.file,
          suggestions,
        })
      }
    }
    setGroups(next)
    setApplyTargets(targets)
  }, [projectPath])

  useEffect(() => {
    const load = () => {
      refresh().catch((err: unknown) => console.warn("[Review] Could not load plugin suggestions:", err))
    }
    load()
    return subscribePluginChanges(load)
  }, [refresh])

  return { groups, applyTargets, refresh }
}

interface CardProps {
  suggestion: ManagedFileSuggestion
  disabled: boolean
  onAccept: (entry: Record<string, unknown>) => void
  onDismiss: () => void
}

/**
 * One suggestion: the ways to write it (narrowest first), the chosen pattern in an edit box, and the examples
 * that led to it. For a subject rule each example title shows whether the pattern matches it.
 */
function SuggestionCard({ suggestion: s, disabled, onAccept, onDismiss }: CardProps) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState(0)
  const chosen: Record<string, unknown> = s.options.length > 0 ? { ...s.entry, ...s.options[choice].fields } : s.entry
  const [pattern, setPattern] = useState(typeof chosen.pattern === "string" ? chosen.pattern : "")
  const hasPattern = typeof chosen.pattern === "string"
  const regex = hasPattern ? compilePattern(pattern) : null
  const invalid = hasPattern && regex === null
  const entry = hasPattern ? { ...chosen, pattern } : chosen

  const pick = (index: number) => {
    setChoice(index)
    const next = s.options[index].fields.pattern
    if (typeof next === "string") setPattern(next)
  }

  return (
    <div className="rounded-md border p-3 text-sm">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          {typeof s.entry.note === "string" && <p>{s.entry.note}</p>}
          {s.options.length > 1 && (
            <fieldset className="space-y-1">
              <legend className="mb-1 text-xs text-muted-foreground">{t("suggestionsReview.chooseOption")}</legend>
              {s.options.map((o, i) => (
                <label key={`${o.label}-${i}`} className="flex cursor-pointer items-center gap-2 text-xs">
                  <input type="radio" name={`option-${s.fingerprint}`} checked={choice === i} onChange={() => pick(i)} />
                  <span className="break-all">{o.label}</span>
                </label>
              ))}
            </fieldset>
          )}
          {hasPattern && (
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor={`pattern-${s.fingerprint}`}>
                {t("suggestionsReview.pattern", { field: String(chosen.field ?? ""), action: String(chosen.action ?? "") })}
              </label>
              <input
                id={`pattern-${s.fingerprint}`}
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                spellCheck={false}
                className={`w-full rounded border bg-background px-2 py-1 font-mono text-xs ${invalid ? "border-destructive" : ""}`}
              />
              {invalid && <p className="text-xs text-destructive">{t("suggestionsReview.invalidPattern")}</p>}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-col gap-1.5">
          <Button size="sm" disabled={disabled || invalid || (hasPattern && pattern.trim() === "")} onClick={() => onAccept(entry)}>
            <Check className="mr-1 h-3.5 w-3.5" />
            {t("suggestionsReview.accept")}
          </Button>
          <Button size="sm" variant="outline" disabled={disabled} onClick={onDismiss}>
            <X className="mr-1 h-3.5 w-3.5" />
            {t("suggestionsReview.dismiss")}
          </Button>
        </div>
      </div>
      {s.evidence.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-muted-foreground">{t("suggestionsReview.evidence")}</p>
          <ul className="ml-4 mt-1 list-disc space-y-0.5 text-xs text-muted-foreground">
            {s.evidence.map((e, i) => {
              // Only a subject rule can be checked here: the examples list titles, not senders or text.
              const matches = chosen.field === "subject" && regex ? regex.test(e.title) : null
              return (
                <li key={`${e.title}-${i}`}>
                  {e.date && <span className="mr-1.5">{e.date}</span>}
                  <span className="text-foreground">{e.title}</span>
                  {e.reason && <span>: {e.reason}</span>}
                  {matches !== null && (
                    <span className={`ml-1.5 ${matches ? "text-emerald-600" : "text-amber-600"}`}>
                      {matches ? t("suggestionsReview.matches") : t("suggestionsReview.noMatch")}
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

/** The pattern as a case-insensitive regular expression, like the plugin uses; null when it is not valid. */
function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "i")
  } catch {
    // An unfinished pattern while typing; the card shows a warning instead.
    return null
  }
}

interface ViewProps {
  projectPath: string
  groups: SuggestionGroup[]
  applyTargets: ApplyTarget[]
  onChanged: () => Promise<void>
  /** Called after a suggestion was accepted, so the page can keep this tab for applying the rules. */
  onAccepted: () => void
}

/**
 * Applies a plugin's current rules to items imported earlier. It first runs the command as a preview, shows
 * what would change, and runs it for real only after the user confirms.
 */
function ApplyRulesRow({ projectPath, target }: { projectPath: string; target: ApplyTarget }) {
  const { t } = useTranslation()
  const dialog = useAppDialog()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  const apply = async () => {
    setBusy(true)
    setResult(null)
    try {
      const preview = await runInstalledPlugin({ pluginId: target.pluginId, projectPath, command: target.command, dryRun: true, trigger: "review" })
      const removed = preview.stats?.threadsRemoved ?? 0
      const rebuilt = preview.stats?.threadsRebuilt ?? 0
      if (removed + rebuilt === 0) {
        setResult(preview.summary ?? t("suggestionsReview.applyNothing"))
        return
      }
      const ok = await dialog.confirm({
        title: t("suggestionsReview.applyConfirmTitle"),
        message: t("suggestionsReview.applyConfirm", {
          removed,
          rebuilt,
          digest: preview.stats?.messagesToDigest ?? 0,
        }),
        confirmLabel: t("suggestionsReview.applyConfirmButton"),
        variant: "destructive",
      })
      if (!ok) return
      const done = await runInstalledPlugin({ pluginId: target.pluginId, projectPath, command: target.command, trigger: "review" })
      setResult(done.summary ?? null)
    } catch (e: unknown) {
      setResult(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex items-center gap-3 rounded-md border bg-muted/30 p-3 text-xs">
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t("suggestionsReview.applyTitle", { plugin: target.pluginName, target: target.targetTitle })}</p>
        <p className="text-muted-foreground">{result ?? t("suggestionsReview.applyHint")}</p>
      </div>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => { apply().catch((e: unknown) => setResult(String(e))) }}>
        {busy ? t("suggestionsReview.applyChecking") : t("suggestionsReview.applyButton")}
      </Button>
    </div>
  )
}

/** Lists the suggestions per plugin with Accept and Dismiss buttons. */
export function SuggestionsReviewView({ projectPath, groups, applyTargets, onChanged, onAccepted }: ViewProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Accepting first adds the entry to the target file, then removes the suggestion, so a failure in between
  // never loses the suggestion.
  const decide = async (group: SuggestionGroup, suggestion: ManagedFileSuggestion, accept: boolean, entry = suggestion.entry) => {
    const target = group.spec.suggestsFor
    if (!target) return
    setBusy(`${group.pluginId}::${suggestion.fingerprint}`)
    setError(null)
    try {
      if (accept) {
        const current = await readPluginManagedFile(group.pluginId, target.file, projectPath)
        await savePluginManagedFile({
          pluginId: group.pluginId,
          fileId: target.file,
          projectPath,
          data: withAcceptedEntry(current.data, target, entry),
        })
        onAccepted()
      }
      const file = await readPluginManagedFile(group.pluginId, group.spec.id, projectPath)
      await savePluginManagedFile({
        pluginId: group.pluginId,
        fileId: group.spec.id,
        projectPath,
        data: withoutSuggestion(file.data, suggestion.fingerprint),
      })
      await onChanged()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b px-4 py-3">
        <h3 className="text-sm font-semibold">{t("suggestionsReview.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("suggestionsReview.description")}</p>
      </div>
      {error && <p className="px-4 pt-3 text-xs text-destructive">{error}</p>}
      <div className="flex-1 space-y-6 overflow-y-auto p-4">
        {applyTargets.length > 0 && (
          <section className="space-y-2">
            {applyTargets.map((target) => (
              <ApplyRulesRow key={`${target.pluginId}::${target.command}`} projectPath={projectPath} target={target} />
            ))}
          </section>
        )}
        {groups.length === 0 && <p className="text-sm text-muted-foreground">{t("suggestionsReview.noneLeft")}</p>}
        {groups.map((group) => (
          <section key={`${group.pluginId}::${group.spec.id}`} className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground">
              {t("suggestionsReview.groupHeading", { plugin: group.pluginName, target: group.targetTitle })}
            </h4>
            {group.suggestions.map((s) => (
              <SuggestionCard
                key={`${group.pluginId}::${s.fingerprint}`}
                suggestion={s}
                disabled={busy !== null}
                onAccept={(entry) => { decide(group, s, true, entry).catch((e: unknown) => setError(String(e))) }}
                onDismiss={() => { decide(group, s, false).catch((e: unknown) => setError(String(e))) }}
              />
            ))}
          </section>
        ))}
      </div>
    </div>
  )
}
