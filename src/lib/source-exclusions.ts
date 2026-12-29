/**
 * Per-project source exclusion rules (`.llm-wiki/exclude.txt`).
 *
 * Lines starting with `#` are explanatory comments. Other non-empty lines are
 * case-insensitive substring patterns (or `/regex/` literals) matched against
 * a source record's `id`, `title`, `relativePath`, or content header.
 */
import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

export const EXCLUDE_FILE_HEADER = [
  "# Source Exclusion Rules (.llm-wiki/exclude.txt)",
  "# One pattern per line. Matching sources are skipped before import and pruned if already present.",
  "# Lines starting with # are comments. Use plain text (case-insensitive substring) or /regex/.",
  "# Examples:",
  "#   noreply@",
  "#   Weekly Newsletter",
].join("\n")

/** Path of the project's `.llm-wiki/exclude.txt` file. */
export function excludeFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/exclude.txt`
}

/** Returns the trimmed pattern lines, skipping empty lines and `#` comments. */
export function parseExcludePatterns(rawText: string): string[] {
  return rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
}

/** Reads the project's exclusion patterns; returns an empty list when the file is missing or unreadable. */
export async function loadSourceExclusions(projectPath: string): Promise<string[]> {
  const path = excludeFilePath(projectPath)
  if (!(await fileExists(path).catch(() => false))) return []
  try {
    return parseExcludePatterns(await readFile(path))
  } catch {
    return []
  }
}

/** Returns the file text for editing, or just the explanation header when the file is missing or empty. */
export async function readSourceExclusionsText(projectPath: string): Promise<string> {
  const path = excludeFilePath(projectPath)
  if (await fileExists(path).catch(() => false)) {
    const raw = await readFile(path).catch(() => "")
    if (raw.trim()) return raw
  }
  return `${EXCLUDE_FILE_HEADER}\n`
}

/** Saves the edited rules, adding the explanation header when the text does not start with a comment, and returns the patterns. */
export async function saveSourceExclusionsText(
  projectPath: string,
  rawText: string,
): Promise<{ patterns: string[]; text: string }> {
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  const normalized = rawText.replace(/\r\n/g, "\n").trimEnd()
  const finalText = normalized.startsWith("#")
    ? `${normalized}\n`
    : `${EXCLUDE_FILE_HEADER}\n${normalized ? `${normalized}\n` : ""}`
  await writeFileAtomic(excludeFilePath(pp), finalText)
  return {
    patterns: parseExcludePatterns(finalText),
    text: finalText,
  }
}

/** True when any text contains the pattern, ignoring case; a `/regex/` pattern is used as a regular expression unless it is invalid. */
export function matchesExclusionPattern(
  pattern: string,
  candidateTexts: readonly (string | undefined)[],
): boolean {
  const trimmed = pattern.trim()
  if (!trimmed) return false
  if (trimmed.startsWith("/") && trimmed.endsWith("/") && trimmed.length > 2) {
    try {
      const re = new RegExp(trimmed.slice(1, -1), "i")
      return candidateTexts.some((t) => Boolean(t && re.test(t)))
    } catch {
      // Fall back to substring check on invalid regex.
    }
  }
  const needle = trimmed.toLowerCase()
  return candidateTexts.some((t) => Boolean(t && t.toLowerCase().includes(needle)))
}

/** True when any pattern matches the source's id, title, relative path or content header. */
export function isSourceExcluded(
  patterns: readonly string[],
  fields: {
    id?: string
    title?: string
    relativePath?: string
    contentHeader?: string
  },
): boolean {
  if (patterns.length === 0) return false
  const texts = [fields.id, fields.title, fields.relativePath, fields.contentHeader]
  return patterns.some((p) => matchesExclusionPattern(p, texts))
}
