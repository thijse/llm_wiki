/**
 * The settings of the Sources folder activity, which watches the project's raw/sources folder for new or changed files and queues them for processing.
 */
import { FolderSync } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { MAX_USER_CONCURRENCY } from "@/lib/concurrency-limits"
import { SourceFileFiltersEditor } from "./source-file-filters-editor"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
  projectReady: boolean
}

/** Gives the cleaned-up folder watch settings from the draft, and a function that changes some of them. */
function useSourceWatchDraft({ draft, setDraft }: Pick<Props, "draft" | "setDraft">) {
  const config = normalizeSourceWatchConfig(draft.sourceWatchConfig)
  const updateConfig = (patch: Partial<typeof config>) => {
    setDraft("sourceWatchConfig", normalizeSourceWatchConfig({ ...config, ...patch }))
  }
  return { config, updateConfig }
}

/** The Sources folder activity: watching the project's raw/sources folder, and which files it queues. */
export function SourceWatchSection({ draft, setDraft, projectReady }: Props) {
  const { t } = useTranslation()
  const { config, updateConfig } = useSourceWatchDraft({ draft, setDraft })

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.sourceWatch.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.sections.sourceWatch.description")}</p>
      </div>

      <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(event) => updateConfig({ enabled: event.target.checked })}
            disabled={!projectReady}
            className="mt-1 h-4 w-4"
          />
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <FolderSync className="h-4 w-4 text-muted-foreground" />
              {t("settings.sections.sourceWatch.enable")}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("settings.sections.sourceWatch.enableDescription")}
            </p>
          </div>
        </label>

        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={draft.sourceWatchAllProjects}
            onChange={(event) => setDraft("sourceWatchAllProjects", event.target.checked)}
            className="mt-1 h-4 w-4"
          />
          <div className="space-y-1">
            <div className="text-sm font-semibold">{t("settings.sections.sourceWatch.allProjects")}</div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("settings.sections.sourceWatch.allProjectsDescription")}
            </p>
          </div>
        </label>

        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={config.autoIngest}
            onChange={(event) => updateConfig({ autoIngest: event.target.checked })}
            disabled={!projectReady || !config.enabled}
            className="mt-1 h-4 w-4"
          />
          <div className="space-y-1">
            <span className="text-sm font-semibold">{t("settings.sections.sourceWatch.autoIngest")}</span>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("settings.sections.sourceWatch.autoIngestDescription")}
            </p>
          </div>
        </label>

        {!projectReady && (
          <p className="text-xs text-muted-foreground">{t("settings.sections.sourceWatch.noProject")}</p>
        )}
      </div>

      <SourceFileFiltersEditor
        filters={config}
        onChange={(filters) => updateConfig(filters)}
        disabled={!projectReady || !config.enabled}
        scopeHint={t("settings.sections.sourceWatch.filtersScope")}
      />
    </div>
  )
}

/** The Processing sources activity: settings that apply to every queued source, wherever it came from. */
export function SourceProcessingSection({ draft, setDraft, projectReady }: Props) {
  const { t } = useTranslation()
  const { config, updateConfig } = useSourceWatchDraft({ draft, setDraft })

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.sourceProcessing.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.sections.sourceProcessing.description")}</p>
      </div>

      <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-semibold">{t("settings.sections.sourceWatch.parsingConcurrency")}</span>
          <input
            type="number"
            min={1}
            max={MAX_USER_CONCURRENCY}
            value={config.parsingConcurrency}
            onChange={(event) => updateConfig({ parsingConcurrency: Number(event.target.value) || 1 })}
            disabled={!projectReady}
            className="w-24 rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.parsingConcurrencyDescription")}
          </p>
        </label>

        <label className="block space-y-1.5">
          <span className="text-sm font-semibold">{t("settings.sections.sourceWatch.ingestConcurrency")}</span>
          <input
            type="number"
            min={1}
            max={MAX_USER_CONCURRENCY}
            value={config.ingestConcurrency}
            onChange={(event) => updateConfig({ ingestConcurrency: Number(event.target.value) || 1 })}
            disabled={!projectReady}
            className="w-24 rounded-md border border-input bg-background px-2 py-1 text-sm"
          />
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("settings.sections.sourceWatch.ingestConcurrencyDescription")}
          </p>
        </label>

        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={config.persistExtractedMarkdown}
            onChange={(event) => updateConfig({ persistExtractedMarkdown: event.target.checked })}
            disabled={!projectReady}
            className="mt-1 h-4 w-4"
          />
          <div className="space-y-1">
            <span className="text-sm font-semibold">{t("settings.sections.sourceWatch.persistExtractedMarkdown")}</span>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("settings.sections.sourceWatch.persistExtractedMarkdownDescription")}
            </p>
          </div>
        </label>

        {!projectReady && (
          <p className="text-xs text-muted-foreground">{t("settings.sections.sourceWatch.noProject")}</p>
        )}
      </div>
    </div>
  )
}
