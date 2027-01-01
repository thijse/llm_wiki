/**
 * The rules for attachments and shared files that the user can edit in `.llm-wiki/attachment-rules.json`.
 *
 * Connectors send attachments to the host, which reads documents and asks the vision model to describe images.
 * This file lets the user change the question sent with each image, list file names that are always decoration
 * (logos, banners, signature images) so no model is asked, and add file names that must never be read.
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { ensureCommentHeaderOnRawJson, parseCommentedJson, stringifyCommentedJson } from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"

export interface AttachmentRules {
  /** The question sent to the vision model with each image. It must say when to answer DECORATIVE. */
  imagePrompt: string
  /** Regular expressions for image file names that are decoration; such images are skipped without a model. */
  decorativeNamePatterns: string[]
  /** Regular expressions for file names that are never read, on top of the built-in HR and pay names. */
  blockedNamePatterns: string[]
}

export const DEFAULT_IMAGE_PROMPT =
  "Describe what this image shows in 1-2 concise factual sentences. If it is purely a decorative logo, email signature banner, social icon, or divider, reply with exactly: DECORATIVE"

export const DEFAULT_ATTACHMENT_RULES: AttachmentRules = {
  imagePrompt: DEFAULT_IMAGE_PROMPT,
  // Whole words only, so "signature-page-scan.png" is still described; "image001.png" is how mail clients name
  // images in a signature.
  decorativeNamePatterns: ["^image\\d{3}\\.(png|jpe?g|gif)$", "^(logo|banner|signature)(\\d+)?\\.(png|jpe?g|gif|svg)$", "^outlook-.*\\.png$"],
  blockedNamePatterns: [],
}

export const ATTACHMENT_RULES_HEADER: readonly string[] = [
  "Attachment rules (.llm-wiki/attachment-rules.json)",
  "imagePrompt: the question sent to the vision model with each image; keep the DECORATIVE answer in it.",
  "decorativeNamePatterns: image file names (regular expressions, ignoring case) that are skipped without a model.",
  "blockedNamePatterns: file names that are never read, on top of the built-in HR and pay names.",
  "Comments (// or /* ... */) and trailing commas are allowed and kept.",
]

/** Path of the project's `.llm-wiki/attachment-rules.json` file. */
function rulesPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/attachment-rules.json`
}

/** Keeps the text entries of a list that compile as regular expressions. */
function validPatterns(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return fallback
  return raw.filter((p): p is string => {
    if (typeof p !== "string" || !p.trim()) return false
    try {
      new RegExp(p, "i")
      return true
    } catch {
      // A pattern the user typed wrongly is left out instead of breaking attachment reading.
      return false
    }
  })
}

/** Reads the attachment rules; missing or invalid fields keep their defaults. */
export async function loadAttachmentRules(projectPath: string): Promise<AttachmentRules> {
  const raw = await readFile(rulesPath(projectPath)).catch(() => {
    // No rules file yet: the defaults apply.
    return null
  })
  if (raw === null) return { ...DEFAULT_ATTACHMENT_RULES }
  try {
    const parsed = parseCommentedJson<unknown>(raw)
    if (!isRecord(parsed)) return { ...DEFAULT_ATTACHMENT_RULES }
    return {
      imagePrompt:
        typeof parsed.imagePrompt === "string" && parsed.imagePrompt.trim() ? parsed.imagePrompt : DEFAULT_IMAGE_PROMPT,
      decorativeNamePatterns: validPatterns(parsed.decorativeNamePatterns, DEFAULT_ATTACHMENT_RULES.decorativeNamePatterns),
      blockedNamePatterns: validPatterns(parsed.blockedNamePatterns, []),
    }
  } catch {
    // A file with a syntax error falls back to the defaults; the editor shows the error when the user opens it.
    return { ...DEFAULT_ATTACHMENT_RULES }
  }
}

/** True when the file name matches one of the patterns (ignoring case). */
export function matchesAnyPattern(fileName: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => new RegExp(p, "i").test(fileName))
}

/** Returns the rules file text for editing, with its explanation header; the defaults when the file is missing. */
export async function readAttachmentRulesText(projectPath: string): Promise<{ text: string; defaultText: string }> {
  const defaultText = stringifyCommentedJson(DEFAULT_ATTACHMENT_RULES, { defaultHeader: ATTACHMENT_RULES_HEADER })
  const raw = await readFile(rulesPath(projectPath)).catch(() => {
    // No rules file yet: the editor starts from the defaults.
    return null
  })
  if (raw === null) return { text: defaultText, defaultText }
  try {
    return { text: ensureCommentHeaderOnRawJson(raw, ATTACHMENT_RULES_HEADER).formattedText, defaultText }
  } catch {
    // Show the broken text as it is, so the user can fix it.
    return { text: raw, defaultText }
  }
}

/** Saves the edited rules file after checking that it is valid JSON, and returns the saved text. */
export async function saveAttachmentRulesText(projectPath: string, text: string): Promise<{ text: string }> {
  const { formattedText } = ensureCommentHeaderOnRawJson(text, ATTACHMENT_RULES_HEADER)
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(rulesPath(pp), formattedText)
  return { text: formattedText }
}
