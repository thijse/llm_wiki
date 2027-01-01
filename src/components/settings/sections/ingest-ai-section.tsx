/**
 * A settings card that shows which AI model processes new sources, where that choice comes from, and its thinking level.
 * It links to the model settings and lets the user edit the wiki's schema.md and purpose.md instruction files.
 */
import { useCallback } from "react"
import { useTranslation } from "react-i18next"
import { Bot } from "lucide-react"
import { Button } from "@/components/ui/button"
import { writeFileAtomic } from "@/commands/fs"
import { modelRoleForTask, resolveTaskLlmConfig } from "@/lib/llm-task-routing"
import {
  projectInstructionPath,
  readProjectInstructionFile,
  type ProjectInstructionFile,
} from "@/lib/project-instructions"
import { resolveIngestReasoning } from "@/lib/reasoning-capabilities"
import { useWikiStore } from "@/stores/wiki-store"
import { CommentedJsonFileEditor } from "./commented-json-file-editor"

/** What the AI uses when it processes sources: the model role, its thinking level, and the wiki's instructions. */
export function IngestAiSection({ onOpenModelSettings }: { onOpenModelSettings?: () => void }) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const routing = useWikiStore((s) => s.taskModelRouting)
  const projectOverride = useWikiStore((s) => s.projectLlmOverride)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const customPresets = useWikiStore((s) => s.customLlmPresets)

  const role = modelRoleForTask("ingest", routing, projectOverride)
  const config = resolveTaskLlmConfig("ingest", llmConfig, providerConfigs, routing, projectOverride, customPresets)
  const thinking = resolveIngestReasoning(config).mode
  const roleSource = projectOverride.enabled && projectOverride.ingestRole
    ? t("settings.sections.sourceProcessing.ai.roleFromProject")
    : t("settings.sections.sourceProcessing.ai.roleFromGlobal")

  return (
    <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-4">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Bot className="h-4 w-4 text-muted-foreground" />
          {t("settings.sections.sourceProcessing.ai.title")}
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {t("settings.sections.sourceProcessing.ai.description")}
        </p>
      </div>

      <dl className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[10rem_minmax(0,1fr)]">
        <dt className="text-muted-foreground">{t("settings.sections.sourceProcessing.ai.role")}</dt>
        <dd>
          {t(`settings.sections.llm.taskRouting.roles.${role}`)}
          <span className="ml-1 text-muted-foreground">({roleSource})</span>
        </dd>
        <dt className="text-muted-foreground">{t("settings.sections.sourceProcessing.ai.model")}</dt>
        <dd className="break-all font-mono">{config.model || t("settings.sections.sourceProcessing.ai.noModel")}</dd>
        <dt className="text-muted-foreground">{t("settings.sections.sourceProcessing.ai.thinking")}</dt>
        <dd>{t(`settings.sections.llm.reasoning.${thinking}`)}</dd>
      </dl>

      {onOpenModelSettings && (
        <Button size="sm" variant="outline" onClick={onOpenModelSettings}>
          {t("settings.sections.sourceProcessing.ai.openModels")}
        </Button>
      )}

      {project?.path && (
        <div className="space-y-3 border-t pt-3">
          <InstructionFileEditor projectPath={project.path} file="schema.md" />
          <InstructionFileEditor projectPath={project.path} file="purpose.md" />
        </div>
      )}
    </div>
  )
}

/** A plain text editor for one of the project's instruction files, saved straight to disk. */
function InstructionFileEditor({ projectPath, file }: { projectPath: string; file: ProjectInstructionFile }) {
  const { t } = useTranslation()
  const key = file === "schema.md" ? "schema" : "purpose"
  const loadFile = useCallback(
    async () => ({ text: await readProjectInstructionFile(projectPath, file), defaultText: "" }),
    [projectPath, file],
  )
  const saveFile = useCallback(
    async (text: string) => {
      await writeFileAtomic(projectInstructionPath(projectPath, file), text)
      return { text }
    },
    [projectPath, file],
  )
  return (
    <CommentedJsonFileEditor
      title={t(`settings.sections.sourceProcessing.ai.${key}Title`)}
      filePathLabel={file}
      description={t(`settings.sections.sourceProcessing.ai.${key}Description`)}
      hoverHelp={t(`settings.sections.sourceProcessing.ai.${key}Hover`)}
      rawTextMode
      markdown
      loadFile={loadFile}
      saveFile={saveFile}
    />
  )
}
