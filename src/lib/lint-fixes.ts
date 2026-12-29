/**
 * The quick fixes the lint page offers: add a missing link, point a broken link at a suggested page,
 * or create a placeholder page for a link target that does not exist yet.
 */
import { createDirectory, fileExists, writeFile } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { makeQuerySlug } from "@/lib/wiki-filename"
import { inferWikiTypeFromPath } from "@/lib/wiki-page-types"

/** Turns a page path into a link target: forward slashes, without `wiki/` in front and without `.md`. */
export function lintLinkTarget(target: string): string {
  return normalizePath(target)
    .replace(/^wiki\//i, "")
    .replace(/\.md$/i, "")
    .trim()
}

/** The link target in lower case, for comparing two targets. */
function normalizedLintLinkTarget(target: string): string {
  return lintLinkTarget(target).toLowerCase()
}

/** True when the page already links to the target, with or without a display name. */
function hasWikilinkToTarget(content: string, target: string): boolean {
  const normalized = normalizedLintLinkTarget(target)
  return Array.from(content.matchAll(/\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g))
    .some((match) => normalizedLintLinkTarget(match[1]) === normalized)
}

/**
 * Adds a link to the target under the page's "Related" heading, creating the heading at the end when
 * it is missing. Does nothing when the page already links there.
 */
export function appendWikilink(content: string, target: string): string {
  const linkTarget = lintLinkTarget(target)
  if (hasWikilinkToTarget(content, linkTarget)) return content
  const linkLine = `- [[${linkTarget}]]`
  const relatedHeading = /^##\s+Related\s*$/im.exec(content)
  if (relatedHeading) {
    const insertAt = relatedHeading.index + relatedHeading[0].length
    return `${content.slice(0, insertAt)}\n${linkLine}${content.slice(insertAt)}`
  }
  return `${content.trimEnd()}\n\n## Related\n${linkLine}\n`
}

/** Points every link to the broken target at the suggested target instead, keeping each link's display name. */
export function rewriteWikilinkTarget(
  content: string,
  brokenTarget: string,
  suggestedTarget: string,
): string {
  const broken = normalizedLintLinkTarget(brokenTarget)
  const replacement = lintLinkTarget(suggestedTarget)
  return content.replace(
    /\[\[([^\]|]+?)(\|[^\]]+?)?\]\]/g,
    (match, rawTarget: string, rawAlias?: string) => {
      if (normalizedLintLinkTarget(rawTarget) !== broken) return match
      return `[[${replacement}${rawAlias ?? ""}]]`
    },
  )
}

/**
 * The path inside `wiki/` for a placeholder page for a broken link. A target without a folder goes
 * into `queries/`.
 */
export function stubRelativePathFromBrokenTarget(brokenTarget: string): string {
  const normalized = lintLinkTarget(brokenTarget)
  const parts = normalized
    .split("/")
    .map((part) => makeQuerySlug(part))
    .filter(Boolean)
  const rel = parts.length > 1
    ? parts.join("/")
    : `queries/${parts[0] ?? "missing-page"}`
  return `${rel}.md`
}

/** A readable title from the link target's last part, with dashes and underscores turned into spaces. */
function stubTitleFromBrokenTarget(brokenTarget: string): string {
  return getFileName(lintLinkTarget(brokenTarget))
    .replace(/[-_]+/g, " ")
    .trim() || "Missing Page"
}

/**
 * Creates a short placeholder page for a broken link, unless the page already exists. The write is
 * recorded as a lint fix.
 */
export async function ensureBrokenLinkStub(
  projectPath: string,
  brokenTarget: string,
): Promise<{ fullPath: string; relativePath: string; created: boolean }> {
  const relativePath = stubRelativePathFromBrokenTarget(brokenTarget)
  const fullPath = `${projectPath}/wiki/${relativePath}`
  if (await fileExists(fullPath)) {
    return { fullPath, relativePath, created: false }
  }

  const parent = fullPath.split("/").slice(0, -1).join("/")
  await createDirectory(parent)
  const title = stubTitleFromBrokenTarget(brokenTarget)
  const date = new Date().toISOString().slice(0, 10)
  const pageType = inferWikiTypeFromPath(`wiki/${relativePath}`) ?? "query"
  const content = [
    "---",
    `type: ${pageType}`,
    `title: "${title.replace(/"/g, '\\"')}"`,
    `created: ${date}`,
    `updated: ${date}`,
    "tags: [stub, lint]",
    "related: []",
    "sources: []",
    "---",
    "",
    `# ${title}`,
    "",
    "Created by Wiki Lint as a placeholder for a missing wikilink target.",
    "",
  ].join("\n")
  await withWriteAuthor(
    { author: "maintenance:lint-fix", activity: "lint", reason: `Created stub page for missing link [[${brokenTarget}]]` },
    () => writeFile(fullPath, content),
  )
  return { fullPath, relativePath, created: true }
}
