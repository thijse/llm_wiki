/**
 * A settings page with every prompt in one place: the app's own prompts (ingest, lint, image descriptions, chat),
 * the prompts of all installed plugins, grouped by plugin, and the shared text that the triage prompts insert
 * (owner, HR rule, notes) with the prompts that use it. Each opens in the large prompt editor.
 */
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import {
  BUILTIN_PROMPT_DEFAULTS,
  BUILTIN_PROMPT_IDS,
  isBuiltinPromptChanged,
  loadBuiltinPrompts,
  saveBuiltinPrompt,
  type BuiltinPromptId,
} from "@/lib/builtin-prompts"
import { loadPromptCatalog, savePluginPrompt, type PromptCatalogEntry } from "@/lib/prompt-catalog"
import { promptsUsingPlaceholder, SHARED_PROMPT_PARTS } from "@/lib/prompt-placeholders"
import {
  DEFAULT_TRIAGE_PROMPT_PARTS,
  loadTriagePromptParts,
  saveTriagePromptPart,
  type TriagePromptParts,
} from "@/lib/triage-prompts"
import { PromptEditorDialog } from "./prompt-editor-dialog"

type Selected =
  | { kind: "prompt"; entry: PromptCatalogEntry }
  | { kind: "part"; name: string }
  | { kind: "builtin"; id: BuiltinPromptId }

/** Lists every prompt and shared part; opening one shows the editor. */
export function AllPromptsSection({ projectPath }: { projectPath?: string }) {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<PromptCatalogEntry[]>([])
  const [parts, setParts] = useState<TriagePromptParts>(DEFAULT_TRIAGE_PROMPT_PARTS)
  const [builtins, setBuiltins] = useState<Record<BuiltinPromptId, string>>({ ...BUILTIN_PROMPT_DEFAULTS })
  const [selected, setSelected] = useState<Selected | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const [catalog, loadedParts, loadedBuiltins] = await Promise.all([
      loadPromptCatalog(projectPath),
      projectPath ? loadTriagePromptParts(projectPath) : Promise.resolve(DEFAULT_TRIAGE_PROMPT_PARTS),
      loadBuiltinPrompts(projectPath),
    ])
    setEntries(catalog)
    setParts(loadedParts)
    setBuiltins(loadedBuiltins)
  }, [projectPath])

  useEffect(() => {
    refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [refresh])

  const byPlugin = new Map<string, PromptCatalogEntry[]>()
  for (const entry of entries) byPlugin.set(entry.pluginId, [...(byPlugin.get(entry.pluginId) ?? []), entry])
  const promptTexts = entries.map((entry) => ({ id: `${entry.pluginName}: ${entry.title}`, text: entry.text }))

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-lg font-semibold">{t("settings.sections.activity.allPromptsTitle")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.sections.activity.allPromptsDescription")}</p>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}

      <section className="space-y-1.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("settings.sections.activity.allPromptsBuiltin")}
        </h4>
        {!projectPath && (
          <p className="text-xs text-muted-foreground">{t("settings.sections.activity.allPromptsNeedsProject")}</p>
        )}
        {BUILTIN_PROMPT_IDS.map((id) => (
          <div key={id} className="flex items-start justify-between gap-3 rounded-md border p-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {t(`settings.sections.activity.builtinPrompt_${id}`)}
                <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                  {t(isBuiltinPromptChanged(id, builtins[id])
                    ? "settings.sections.activity.allPromptsEdited"
                    : "settings.sections.activity.allPromptsDefault")}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t(`settings.sections.activity.builtinPromptDesc_${id}`)}</p>
            </div>
            <Button size="sm" variant="outline" disabled={!projectPath} onClick={() => setSelected({ kind: "builtin", id })}>
              {t("settings.sections.plugins.promptEditorOpen")}
            </Button>
          </div>
        ))}
      </section>

      {[...byPlugin.values()].map((group) => (
        <section key={group[0].pluginId} className="space-y-1.5">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {group[0].pluginName}
            {!group[0].enabled && (
              <span className="ml-2 font-normal normal-case">{t("settings.sections.plugins.disabledBadge")}</span>
            )}
          </h4>
          {group.map((entry) => {
            const edited = entry.text.trim() !== entry.defaultText.trim()
            return (
              <div key={entry.id} className="flex items-start justify-between gap-3 rounded-md border p-2.5">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {entry.title}
                    <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                      {entry.role}
                    </span>
                    <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                      {t(edited ? "settings.sections.activity.allPromptsEdited" : "settings.sections.activity.allPromptsDefault")}
                    </span>
                  </p>
                  {entry.description && <p className="mt-0.5 text-xs text-muted-foreground">{entry.description}</p>}
                </div>
                <Button size="sm" variant="outline" onClick={() => setSelected({ kind: "prompt", entry })}>
                  {t("settings.sections.plugins.promptEditorOpen")}
                </Button>
              </div>
            )
          })}
        </section>
      ))}

      <section className="space-y-1.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("settings.sections.activity.allPromptsShared")}
        </h4>
        {Object.entries(SHARED_PROMPT_PARTS).map(([name, key]) => {
          const usedBy = promptsUsingPlaceholder(name, promptTexts)
          return (
            <div key={name} className="flex items-start justify-between gap-3 rounded-md border p-2.5">
              <div className="min-w-0">
                <p className="font-mono text-sm font-medium">{`{{${name}}}`}</p>
                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {parts[key] || t("settings.sections.plugins.promptEditorEmptyValue")}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {usedBy.length > 0
                    ? t("settings.sections.activity.allPromptsUsedBy", { names: usedBy.join(", ") })
                    : t("settings.sections.activity.allPromptsUnused")}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={!projectPath}
                onClick={() => setSelected({ kind: "part", name })}
              >
                {t("settings.sections.plugins.promptEditorOpen")}
              </Button>
            </div>
          )
        })}
      </section>

      {selected?.kind === "prompt" && (
        <PromptEditorDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelected(null)
          }}
          title={`${selected.entry.pluginName}: ${selected.entry.title}`}
          description={selected.entry.description}
          value={selected.entry.text}
          defaultValue={selected.entry.defaultText}
          projectPath={projectPath}
          role={selected.entry.role}
          saveLabel={t("settings.sections.plugins.promptEditorSave")}
          onSharedPartSaved={() => {
            refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
          }}
          onSave={async (text) => {
            await savePluginPrompt(selected.entry.pluginId, selected.entry.id, text, projectPath)
            await refresh()
          }}
        />
      )}
      {selected?.kind === "builtin" && projectPath && (
        <PromptEditorDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelected(null)
          }}
          title={t(`settings.sections.activity.builtinPrompt_${selected.id}`)}
          description={`${t(`settings.sections.activity.builtinPromptDesc_${selected.id}`)} ${t("settings.sections.activity.builtinPromptFixedPart")}`}
          value={builtins[selected.id]}
          defaultValue={BUILTIN_PROMPT_DEFAULTS[selected.id]}
          placeholders={false}
          projectPath={projectPath}
          role={selected.id === "image-caption" ? undefined : "light"}
          saveLabel={t("settings.sections.plugins.promptEditorSave")}
          onSave={async (text) => {
            await saveBuiltinPrompt(projectPath, selected.id, text)
            await refresh()
          }}
        />
      )}
      {selected?.kind === "part" && projectPath && (
        <PromptEditorDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelected(null)
          }}
          title={`{{${selected.name}}}`}
          description={t(`settings.sections.plugins.promptPlaceholder_${selected.name}`)}
          value={parts[SHARED_PROMPT_PARTS[selected.name]]}
          defaultValue={DEFAULT_TRIAGE_PROMPT_PARTS[SHARED_PROMPT_PARTS[selected.name]]}
          placeholders={false}
          saveLabel={t("settings.sections.plugins.promptSharedPartSave")}
          onSave={async (text) => {
            await saveTriagePromptPart(projectPath, SHARED_PROMPT_PARTS[selected.name], text)
            await refresh()
          }}
        />
      )}
    </div>
  )
}
