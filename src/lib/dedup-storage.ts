/**
 * Persistence for the dedup tool's "not duplicates" whitelist.
 *
 * When the user reviews a candidate group and says "these are NOT
 * the same thing", we record the group so the next detector run
 * doesn't re-suggest it. Stored as a JSON array-of-arrays where
 * each inner array is one whitelisted group of slugs (lowercased,
 * sorted — see the canonical key logic in `dedup.ts`).
 *
 * Lives next to ingest-cache.json / image-caption-cache.json /
 * lexical-graph.json (when added) — same `.llm-wiki/` directory,
 * same JSON-on-disk pattern.
 */
import { createDirectory, readFile, writeFile, fileExists } from "@/commands/fs"
import {
  ensureCommentHeaderOnRawJson,
  parseCommentedJson,
  stringifyCommentedJson,
} from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"

const FILE_NAME = ".llm-wiki/dedup-not-duplicates.json"

export const DEDUP_WHITELIST_FILE_HEADER: readonly string[] = [
  "Duplicate Scan Ignore List (.llm-wiki/dedup-not-duplicates.json)",
  "Lists groups of wiki page slugs that you marked as distinct pages (not duplicates).",
  "Comments (// or /* ... */) and trailing commas are allowed and preserved.",
  "",
  "Format: an array of string arrays, for example:",
  "  [",
  "    [\"project-alpha-2025\", \"project-alpha-2026\"]",
  "  ]",
  "Leave as [] (default) when no page pairs are excluded.",
]

/** Reads the groups the user marked as not duplicates. Returns an empty list when the file is missing or cannot be read. */
export async function loadNotDuplicates(projectPath: string): Promise<string[][]> {
  const pp = normalizePath(projectPath)
  const filePath = `${pp}/${FILE_NAME}`
  try {
    if (!(await fileExists(filePath))) return []
  } catch {
    return []
  }
  try {
    const content = await readFile(filePath)
    const parsed = parseCommentedJson<unknown>(content)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (g): g is string[] =>
        Array.isArray(g) && g.every((s) => typeof s === "string"),
    )
  } catch {
    return []
  }
}

/** Writes the not-duplicates list, keeping the comments that are already in the file. */
export async function saveNotDuplicates(
  projectPath: string,
  list: string[][],
): Promise<void> {
  const pp = normalizePath(projectPath)
  const filePath = `${pp}/${FILE_NAME}`
  const existingText = await readFile(filePath).catch(() => null)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFile(
    filePath,
    stringifyCommentedJson(list, {
      defaultHeader: DEDUP_WHITELIST_FILE_HEADER,
      existingText,
    }),
  )
}

/** Returns the file text for editing, with the explaining header added. A missing file gives an empty list with the header. */
export async function readNotDuplicatesFileText(projectPath: string): Promise<string> {
  const filePath = `${normalizePath(projectPath)}/${FILE_NAME}`
  const existing = await readFile(filePath).catch(() => null)
  if (existing !== null) {
    try {
      return ensureCommentHeaderOnRawJson(existing, DEDUP_WHITELIST_FILE_HEADER).formattedText
    } catch {
      return existing
    }
  }
  return stringifyCommentedJson([], {
    defaultHeader: DEDUP_WHITELIST_FILE_HEADER,
  })
}

/** Checks text the user edited, saves it if it is a list of lists of page names, and throws a readable error otherwise. */
export async function saveNotDuplicatesFileText(
  projectPath: string,
  rawText: string,
): Promise<{ groups: string[][]; text: string }> {
  const { parsed, formattedText } = ensureCommentHeaderOnRawJson(
    rawText,
    DEDUP_WHITELIST_FILE_HEADER,
  )
  if (!Array.isArray(parsed)) {
    throw new Error(
      "Not-duplicates file must be a JSON array of string arrays, such as [[\"page-a\", \"page-b\"]].",
    )
  }
  const rawOuter: readonly unknown[] = parsed
  const groups: string[][] = []
  for (const entry of rawOuter) {
    if (!Array.isArray(entry)) {
      throw new Error(
        "Not-duplicates file must be a JSON array of string arrays, such as [[\"page-a\", \"page-b\"]].",
      )
    }
    const rawInner: readonly unknown[] = entry
    const slugs: string[] = []
    for (const s of rawInner) {
      if (typeof s !== "string" || s.trim() === "") {
        throw new Error(
          "Not-duplicates file must be a JSON array of string arrays, such as [[\"page-a\", \"page-b\"]].",
        )
      }
      slugs.push(s)
    }
    groups.push(slugs)
  }
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFile(`${pp}/${FILE_NAME}`, formattedText)
  return { groups, text: formattedText }
}

/**
 * Add a group to the whitelist. Idempotent — if the same group
 * (in any order, any casing) is already present, this is a no-op.
 */
export async function addNotDuplicate(
  projectPath: string,
  slugs: string[],
): Promise<void> {
  if (slugs.length < 2) return
  const list = await loadNotDuplicates(projectPath)
  const normNew = canonicalKey(slugs)
  for (const existing of list) {
    if (canonicalKey(existing) === normNew) return // already there
  }
  list.push([...slugs].sort())
  await saveNotDuplicates(projectPath, list)
}

/** Builds a key for a group of page names that does not depend on order or letter case. */
function canonicalKey(slugs: string[]): string {
  return [...slugs].map((s) => s.toLowerCase()).sort().join(",")
}
