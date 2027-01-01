/**
 * "Try it" for the prompt editor: sends a prompt that is still being edited, with a sample text, to the model and
 * returns the answer together with exactly what was sent. A triage prompt (one that uses `{{verdict-format}}`)
 * is sent the way the triage step sends it, so the answer shows how a real item would be judged.
 */
import { generateWithModelRole, type ModelRole } from "@/lib/platform-services"
import { renderPromptTemplate } from "@/lib/plugins/manifest"
import { readProjectInstructionFile } from "@/lib/project-instructions"
import { buildTriageUserPrompt, redactSensitiveText } from "@/lib/source-triage"
import { buildTriageSystemPrompt, type TriageMode } from "@/lib/triage-prompts"

export interface PromptTryRequest {
  projectPath: string
  promptText: string
  sample: string
  role?: ModelRole
  mode?: TriageMode
  signal?: AbortSignal
}

export interface PromptTryResult {
  answer: string
  model: string
  systemPrompt: string
  userPrompt: string
}

/** True for prompts the triage step uses: they ask for its answer format. */
export function isTriagePrompt(text: string): boolean {
  return /\{\{\s*verdict-format\s*\}\}/.test(text)
}

/** Fills the placeholders the plugin runner fills before a prompt reaches the plugin. */
function fillRunPlaceholders(text: string, projectPath: string): string {
  return renderPromptTemplate(text, {
    project: projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? projectPath,
    projectPath,
    today: new Date().toISOString().slice(0, 10),
    language: "en",
  })
}

/** Sends the prompt and the sample to the model and returns its answer and what was sent. */
export async function tryPrompt(req: PromptTryRequest): Promise<PromptTryResult> {
  const filled = fillRunPlaceholders(req.promptText, req.projectPath)
  let systemPrompt = filled
  let userPrompt = req.sample
  if (isTriagePrompt(req.promptText)) {
    const mode = req.mode ?? "value"
    const title = req.sample.trim().split("\n")[0]?.slice(0, 120) || "Sample"
    const purpose = await readProjectInstructionFile(req.projectPath, "purpose.md")
    systemPrompt = await buildTriageSystemPrompt(req.projectPath, filled, mode)
    userPrompt = buildTriageUserPrompt(
      { id: "sample", title, content: req.sample },
      redactSensitiveText(req.sample),
      [],
      purpose,
      mode,
    )
  }
  const result = await generateWithModelRole({
    projectPath: req.projectPath,
    role: req.role,
    systemPrompt,
    userPrompt,
    signal: req.signal,
  })
  return { answer: result.text, model: `${result.provider} / ${result.model}`, systemPrompt, userPrompt }
}
