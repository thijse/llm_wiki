/**
 * The `{{name}}` placeholders a prompt can use, with the text each one is replaced with for the open project.
 * The prompt editor lists them as inserts and shows their current text as a sample, so the user sees what the
 * model will receive. The values match what the plugin runner and the triage step fill in.
 */
import type { Parent, Root, RootContent, Text } from "mdast"
import { loadAliasCatalog } from "@/lib/alias-catalog"
import { KNOWN_PROMPT_PLACEHOLDERS } from "@/lib/plugins/manifest"
import {
  DEFAULT_TRIAGE_PROMPT_PARTS,
  loadTriagePromptParts,
  triagePlaceholderValues,
  type TriageMode,
  type TriagePromptParts,
} from "@/lib/triage-prompts"

export type PromptPlaceholderName = (typeof KNOWN_PROMPT_PLACEHOLDERS)[number]

export interface PromptPlaceholder {
  name: PromptPlaceholderName
  /** "run": filled in every plugin prompt; "triage": filled only in triage prompts. */
  group: "run" | "triage"
}

const RUN_PLACEHOLDERS = new Set<string>(["project", "projectPath", "today", "language"])

/** The placeholders whose text the user edits as shared text, with the key in the prompt parts file. */
export const SHARED_PROMPT_PARTS: Readonly<Record<string, keyof TriagePromptParts>> = {
  owner: "owner",
  "hr-material": "hrMaterial",
  notes: "notes",
}

/** The ids of the given prompts that use a placeholder, for a "used by" line. */
export function promptsUsingPlaceholder(
  name: string,
  prompts: readonly { id: string; text: string }[],
): string[] {
  const pattern = new RegExp(`\\{\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}\\}`)
  return prompts.filter((prompt) => pattern.test(prompt.text)).map((prompt) => prompt.id)
}

export const PROMPT_PLACEHOLDERS: readonly PromptPlaceholder[] = KNOWN_PROMPT_PLACEHOLDERS.map((name) => ({
  name,
  group: RUN_PLACEHOLDERS.has(name) ? "run" : "triage",
}))

/** The text each placeholder gets for this project; without a project, the triage parts use their defaults. */
export async function loadPromptPlaceholderSamples(
  projectPath?: string,
  mode: TriageMode = "value",
): Promise<Record<string, string>> {
  const [parts, catalog] = projectPath
    ? await Promise.all([loadTriagePromptParts(projectPath), loadAliasCatalog(projectPath)])
    : [{ ...DEFAULT_TRIAGE_PROMPT_PARTS }, []]
  return {
    project: projectPath ? (projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? projectPath) : "",
    projectPath: projectPath ?? "",
    today: new Date().toISOString().slice(0, 10),
    language: "en",
    ...triagePlaceholderValues(parts, catalog, mode),
  }
}

export type PromptPreviewNode =
  | { type: "text"; value: string }
  | { type: "placeholder"; name: string; value: string | null }

/** Splits a text into plain parts and `{{name}}` placeholders, with each placeholder's sample (null when unknown). */
export function splitPromptPlaceholders(text: string, samples: Record<string, string>): PromptPreviewNode[] {
  const nodes: PromptPreviewNode[] = []
  let last = 0
  for (const match of text.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
    const index = match.index
    if (index > last) nodes.push({ type: "text", value: text.slice(last, index) })
    const name = match[1]
    nodes.push({ type: "placeholder", name, value: Object.prototype.hasOwnProperty.call(samples, name) ? samples[name] : null })
    last = index + match[0].length
  }
  if (last < text.length) nodes.push({ type: "text", value: text.slice(last) })
  return nodes
}

/**
 * Remark plugin for the prompt preview: replaces each `{{name}}` in the text with its sample, marked so the reader
 * sees what was filled in. Unknown placeholders stay as written, marked as a warning; code is left alone.
 */
export function remarkPromptPlaceholders(samples: Record<string, string>, emptyLabel: string) {
  const mark = (node: PromptPreviewNode): Text => {
    if (node.type === "text") return { type: "text", value: node.value }
    const known = node.value !== null
    return {
      type: "text",
      value: known ? node.value || emptyLabel : `{{${node.name}}}`,
      data: {
        hName: "span",
        hProperties: {
          className: known
            ? ["rounded", "bg-primary/15", "px-0.5", "text-foreground", "ring-1", "ring-primary/25"]
            : ["rounded", "bg-destructive/15", "px-0.5", "text-destructive"],
          title: `{{${node.name}}}`,
          "data-placeholder": node.name,
        },
      } as Text["data"],
    }
  }
  const walk = (parent: Parent) => {
    parent.children = parent.children.flatMap((child): RootContent[] => {
      if (child.type === "text") return splitPromptPlaceholders(child.value, samples).map(mark)
      if ("children" in child) walk(child)
      return [child]
    }) as Parent["children"]
  }
  return () => (tree: Root) => walk(tree)
}
