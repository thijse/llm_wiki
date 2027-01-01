/**
 * The prompts the triage step sends to the model, and the shared pieces they are built from.
 *
 * Each connector may bring its own triage prompt (a `prompts` entry in its `plugin.json`, editable in Settings).
 * Prompts can use shared pieces such as `{{owner}}`, `{{projects}}` and `{{hr-material}}`, so one edit in
 * `.llm-wiki/triage-prompt-parts.json` changes every connector's prompt. This module holds the default prompt,
 * reads the parts file and fills in the pieces.
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { loadAliasCatalog, type AliasCatalogEntry } from "@/lib/alias-catalog"
import { ensureCommentHeaderOnRawJson, parseCommentedJson, stringifyCommentedJson } from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import { renderPromptTemplate } from "@/lib/plugins/manifest"
import { isRecord } from "@/rpc/params"

/** What the model is asked to decide: scope and value, or only whether the item is work or personal. */
export type TriageMode = "value" | "scope-only"

/** The shared pieces the user can edit in `.llm-wiki/triage-prompt-parts.json`. */
export interface TriagePromptParts {
  /** How the prompts name the person the wiki belongs to. */
  owner: string
  /** The rule for private HR matters, such as pay or health. */
  hrMaterial: string
  /** Extra notes added to every triage prompt, for example topics that always matter. */
  notes: string
}

export const DEFAULT_TRIAGE_PROMPT_PARTS: TriagePromptParts = {
  owner: "the wiki owner",
  hrMaterial:
    "Pay, performance reviews, health, leave and other HR details about a named person are private: set scope to \"personal\" so the item is left out.",
  notes: "",
}

export const TRIAGE_PROMPT_PARTS_HEADER: readonly string[] = [
  "Shared parts of the triage prompts (.llm-wiki/triage-prompt-parts.json)",
  "Connector triage prompts can use {{owner}}, {{hr-material}} and {{notes}}; a change here changes them all.",
  "{{projects}} is filled from the project names and aliases in purpose.md.",
  "Comments (// or /* ... */) and trailing commas are allowed and kept.",
]

/**
 * The host's own triage prompt, used when a connector does not bring one. It is a system prompt: the item
 * itself follows in the user message.
 */
export const DEFAULT_TRIAGE_SYSTEM_PROMPT = [
  "You sort items that a connector imported into the work knowledge base of {{owner}}.",
  "{{projects}}",
  "Decide the scope: \"work\" when the item is about work, \"personal\" when it is about private life, \"unsure\" when you cannot tell.",
  "Decide the value: \"high\" when it holds decisions, plans, facts, asks or knowledge worth a page of its own; \"low\" when one line in a weekly digest is enough; \"none\" when it is noise such as automatic notices, greetings or calendar replies.",
  "{{hr-material}}",
  "{{notes}}",
  "Write the key fact in one sentence, list the asks and promises, the roles of people when the text says them, and for each attachment whether it is worth keeping.",
  "{{json-only}}",
  "{{verdict-format}}",
].join("\n")

/** The host's prompt for scope-only triage: it only asks whether an item is about work or private life. */
export const DEFAULT_SCOPE_TRIAGE_SYSTEM_PROMPT = [
  "You sort items that a connector imported into the work knowledge base of {{owner}}.",
  "{{projects}}",
  "Decide the scope: \"work\" when the item is about work, \"personal\" when it is about private life, \"unsure\" when you cannot tell.",
  "{{hr-material}}",
  "{{notes}}",
  "Write what the item is about in one sentence.",
  "{{json-only}}",
  "{{verdict-format}}",
].join("\n")

const JSON_ONLY = "Reply with one JSON object only, without any text around it."

const VALUE_FORMAT =
  'Format: {"scope":"work"|"personal"|"unsure","value":"high"|"low"|"none"|"unsure","category":"short label","knowledge":"one sentence","asks":[{"from":"","to":"","what":"","due":""}],"peopleRoles":{"Name":"Role"},"people":["Name"],"attachments":[{"name":"","keep":true,"gist":"one sentence"}],"massMail":false,"doubt":false,"reason":"short reason"}. Set "doubt" to true when you are not sure of your answer.'

const SCOPE_FORMAT =
  'Format: {"scope":"work"|"personal"|"unsure","category":"short label","knowledge":"one sentence","doubt":false,"reason":"short reason"}. Set "doubt" to true when you are not sure of your answer.'

/** Path of the project's `.llm-wiki/triage-prompt-parts.json` file. */
function partsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/triage-prompt-parts.json`
}

/** Reads the shared prompt parts; missing or invalid fields keep their defaults. */
export async function loadTriagePromptParts(projectPath: string): Promise<TriagePromptParts> {
  const raw = await readFile(partsPath(projectPath)).catch(() => {
    // No parts file yet: the defaults apply.
    return null
  })
  if (raw === null) return { ...DEFAULT_TRIAGE_PROMPT_PARTS }
  try {
    const parsed = parseCommentedJson<unknown>(raw)
    if (!isRecord(parsed)) return { ...DEFAULT_TRIAGE_PROMPT_PARTS }
    const text = (key: keyof TriagePromptParts): string =>
      typeof parsed[key] === "string" ? (parsed[key] as string) : DEFAULT_TRIAGE_PROMPT_PARTS[key]
    return { owner: text("owner").trim() || DEFAULT_TRIAGE_PROMPT_PARTS.owner, hrMaterial: text("hrMaterial"), notes: text("notes") }
  } catch {
    // A file with a syntax error falls back to the defaults; the editor shows the error when the user opens it.
    return { ...DEFAULT_TRIAGE_PROMPT_PARTS }
  }
}

/** Returns the parts file text for editing, with its explanation header; the defaults when the file is missing. */
export async function readTriagePromptPartsText(projectPath: string): Promise<{ text: string; defaultText: string }> {
  const defaultText = stringifyCommentedJson(DEFAULT_TRIAGE_PROMPT_PARTS, { defaultHeader: TRIAGE_PROMPT_PARTS_HEADER })
  const raw = await readFile(partsPath(projectPath)).catch(() => {
    // No parts file yet: the editor starts from the defaults.
    return null
  })
  if (raw === null) return { text: defaultText, defaultText }
  try {
    return { text: ensureCommentHeaderOnRawJson(raw, TRIAGE_PROMPT_PARTS_HEADER).formattedText, defaultText }
  } catch {
    // Show the broken text as it is, so the user can fix it.
    return { text: raw, defaultText }
  }
}

/** Saves the edited parts file after checking that it is valid JSON, and returns the saved text. */
export async function saveTriagePromptPartsText(projectPath: string, text: string): Promise<{ text: string }> {
  const { formattedText } = ensureCommentHeaderOnRawJson(text, TRIAGE_PROMPT_PARTS_HEADER)
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(partsPath(pp), formattedText)
  return { text: formattedText }
}

/** Saves one shared part and keeps the file's comments and the other parts. */
export async function saveTriagePromptPart(
  projectPath: string,
  key: keyof TriagePromptParts,
  value: string,
): Promise<TriagePromptParts> {
  const { text } = await readTriagePromptPartsText(projectPath)
  let current: Record<string, unknown> = {}
  try {
    const parsed = parseCommentedJson<unknown>(text)
    if (isRecord(parsed)) current = parsed
  } catch {
    // A broken file is replaced by the valid parts, starting from the defaults.
    current = { ...DEFAULT_TRIAGE_PROMPT_PARTS }
  }
  const next = { ...DEFAULT_TRIAGE_PROMPT_PARTS, ...current, [key]: value }
  await saveTriagePromptPartsText(
    projectPath,
    stringifyCommentedJson(next, { existingText: text, defaultHeader: TRIAGE_PROMPT_PARTS_HEADER }),
  )
  return loadTriagePromptParts(projectPath)
}

/** One line naming the known projects and their other names, or an empty string when there are none. */
export function describeProjects(catalog: readonly AliasCatalogEntry[]): string {
  if (catalog.length === 0) return ""
  const items = catalog.map((entry) => {
    const others = entry.aliases.filter((a) => a.toLowerCase() !== entry.project.toLowerCase())
    return others.length > 0 ? `${entry.project} (also called ${others.join(", ")})` : entry.project
  })
  return `Known projects: ${items.join("; ")}. Items about these projects are work.`
}

/** The text each triage placeholder is replaced with. */
export function triagePlaceholderValues(
  parts: TriagePromptParts,
  catalog: readonly AliasCatalogEntry[],
  mode: TriageMode,
): Record<string, string> {
  return {
    owner: parts.owner,
    "hr-material": parts.hrMaterial,
    notes: parts.notes,
    projects: describeProjects(catalog),
    "json-only": JSON_ONLY,
    "verdict-format": mode === "scope-only" ? SCOPE_FORMAT : VALUE_FORMAT,
  }
}

/** Fills the triage placeholders of a prompt and removes the lines that end up empty. */
export function renderTriagePrompt(
  template: string,
  parts: TriagePromptParts,
  catalog: readonly AliasCatalogEntry[],
  mode: TriageMode,
): string {
  const filled = renderPromptTemplate(template, triagePlaceholderValues(parts, catalog, mode))
  // A placeholder with an empty value leaves a blank line; keep at most one blank line in a row.
  return filled.replace(/\n[ \t]*(?=\n)/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
}

/** Builds the system prompt for one triage call from the connector's prompt, or the host's default prompt. */
export async function buildTriageSystemPrompt(
  projectPath: string,
  connectorPrompt: string | undefined,
  mode: TriageMode,
): Promise<string> {
  const [parts, catalog] = await Promise.all([loadTriagePromptParts(projectPath), loadAliasCatalog(projectPath)])
  const fallback = mode === "scope-only" ? DEFAULT_SCOPE_TRIAGE_SYSTEM_PROMPT : DEFAULT_TRIAGE_SYSTEM_PROMPT
  const template = connectorPrompt?.trim() ? connectorPrompt : fallback
  return renderTriagePrompt(template, parts, catalog, mode)
}

/** A short stable fingerprint of a text (FNV-1a, 32 bits), used to notice when a prompt has changed. */
export function textFingerprint(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}
