import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import {
  ensureCommentHeaderOnRawJson,
  parseCommentedJson,
  stringifyCommentedJson,
} from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"

export const LINT_CONFIG_FILE_HEADER: readonly string[] = [
  "Wiki Lint Settings (.llm-wiki/lint-config.json)",
  "Controls which structural lint checks are muted for this wiki project.",
  "Comments (// or /* ... */) and trailing commas are allowed and preserved.",
  "",
  "Fields:",
  "  \"ignoreOrphan\": Set to true to hide warnings about pages with no incoming links (default: false).",
  "  \"ignoreNoOutlinks\": Set to true to hide warnings about pages with no outgoing links (default: false).",
  "  \"ignorePages\": List of page names or relative wiki paths excluded from lint findings (default: []).",
]

export interface LintConfig {
  ignoreOrphan: boolean
  ignoreNoOutlinks: boolean
  ignorePages: string[]
}

export const DEFAULT_LINT_CONFIG: LintConfig = {
  ignoreOrphan: false,
  ignoreNoOutlinks: false,
  ignorePages: [],
}

export function normalizeLintConfig(config?: Partial<LintConfig> | null): LintConfig {
  return {
    ignoreOrphan: config?.ignoreOrphan === true,
    ignoreNoOutlinks: config?.ignoreNoOutlinks === true,
    ignorePages: [...new Set((config?.ignorePages ?? [])
      .flatMap((value) => (typeof value === "string" ? value.split(/[,，\n]/) : []))
      .map((value) => value.trim())
      .filter(Boolean))],
  }
}

function lintConfigPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/lint-config.json`
}

export async function loadLintConfig(projectPath: string): Promise<LintConfig> {
  const path = lintConfigPath(projectPath)
  try {
    if (!(await fileExists(path))) return DEFAULT_LINT_CONFIG
    return normalizeLintConfig(parseCommentedJson<Partial<LintConfig>>(await readFile(path)))
  } catch (error) {
    console.warn("[lint] failed to load lint config:", error)
    return DEFAULT_LINT_CONFIG
  }
}

export async function saveLintConfig(
  projectPath: string,
  config: LintConfig,
): Promise<LintConfig> {
  const pp = normalizePath(projectPath)
  const path = lintConfigPath(pp)
  const normalized = normalizeLintConfig(config)
  const existingText = await readFile(path).catch(() => null)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(
    path,
    stringifyCommentedJson(normalized, {
      defaultHeader: LINT_CONFIG_FILE_HEADER,
      existingText,
    }),
  )
  return normalized
}

export async function readLintConfigFileText(projectPath: string): Promise<string> {
  const path = lintConfigPath(projectPath)
  const existing = await readFile(path).catch(() => null)
  if (existing !== null) {
    try {
      return ensureCommentHeaderOnRawJson(existing, LINT_CONFIG_FILE_HEADER).formattedText
    } catch {
      return existing
    }
  }
  return stringifyCommentedJson(DEFAULT_LINT_CONFIG, {
    defaultHeader: LINT_CONFIG_FILE_HEADER,
  })
}

export async function saveLintConfigFileText(
  projectPath: string,
  rawText: string,
): Promise<{ config: LintConfig; text: string }> {
  const { parsed, formattedText } = ensureCommentHeaderOnRawJson(rawText, LINT_CONFIG_FILE_HEADER)
  if (!isRecord(parsed)) {
    throw new Error("Lint settings file must contain a JSON object {...}.")
  }
  const normalized = normalizeLintConfig(parsed as Partial<LintConfig>)
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(lintConfigPath(pp), formattedText)
  return { config: normalized, text: formattedText }
}

