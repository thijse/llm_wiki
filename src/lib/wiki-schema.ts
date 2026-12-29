/**
 * Reads the "Page types" table from the project's schema.md, which says which folder each page type belongs in.
 * It checks that a page sits in the folder for its type and can move a page to the right folder.
 */
import { parseFrontmatter } from "@/lib/frontmatter"
import { readProjectInstructionFile } from "@/lib/project-instructions"

export interface WikiSchemaRouting {
  typeDirs: Record<string, string>
}

export interface WikiSchemaRoutingIssue {
  message: string
}

export interface WikiSchemaRouteCorrection {
  path: string
  message: string | null
}

/** Reads the type-to-folder table from the project's schema.md. Returns null when the file is empty or has no usable rows. */
export async function loadProjectWikiSchemaRouting(
  projectPath: string,
): Promise<WikiSchemaRouting | null> {
  const raw = await readProjectInstructionFile(projectPath, "schema.md")
  if (!raw.trim()) return null

  const routing = parseWikiSchemaRouting(raw)
  return Object.keys(routing.typeDirs).length > 0 ? routing : null
}

/** Reads the type and folder from each table row under the "Page types" heading, skipping rows with an odd type name or a folder outside wiki/. */
export function parseWikiSchemaRouting(markdown: string): WikiSchemaRouting {
  const typeDirs: Record<string, string> = {}
  for (const line of pageTypesSectionLines(markdown)) {
    if (!line.trim().startsWith("|")) continue
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells.length < 2) continue

    const [type, dir] = cells
    if (!/^[a-z][a-z0-9_-]*$/i.test(type)) continue
    if (!isSafeWikiDirectory(dir)) continue

    typeDirs[type] = stripTrailingSlash(dir)
  }

  return { typeDirs }
}

/** Returns the lines under the "Page types" heading, up to the next heading of the same or a higher level. */
function pageTypesSectionLines(markdown: string): string[] {
  const lines = markdown.split("\n")
  const start = lines.findIndex((line) => {
    const match = line.trim().match(/^(#{1,6})\s+(.+?)\s*#*$/)
    return !!match && /^page\s+types$/i.test(match[2].trim())
  })

  if (start < 0) return []

  const headingLevel = lines[start].trim().match(/^(#{1,6})/)?.[1].length ?? 6
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    const heading = line.trim().match(/^(#{1,6})\s+/)
    if (heading && heading[1].length <= headingLevel) break
    out.push(line)
  }
  return out
}

/** Tells whether the schema lists this page type. */
export function schemaDefinesType(
  routing: WikiSchemaRouting | null,
  typeName: string,
): boolean {
  if (!routing) return false
  return Object.prototype.hasOwnProperty.call(routing.typeDirs, typeName)
}

/** Checks that a page's type fits its folder in both directions. Returns a message for the first problem, or null if the page fits or has no type. */
export function validateWikiPageRouting(
  relativePath: string,
  content: string,
  routing: WikiSchemaRouting,
): WikiSchemaRoutingIssue | null {
  const parsed = parseFrontmatter(content)
  const type = parsed.frontmatter?.type
  if (typeof type !== "string" || !type.trim()) return null

  const normalizedPath = normalizeRelativePath(relativePath)
  const actualDir = dirname(normalizedPath)
  const expectedDir = routing.typeDirs[type]
  if (expectedDir && actualDir !== expectedDir) {
    return {
      message: `Page type "${type}" must be under "${expectedDir}/". Current directory: "${actualDir}".`,
    }
  }

  const allowedTypes = allowedTypesForSchemaPath(normalizedPath, routing)
  if (allowedTypes.length > 0 && !allowedTypes.includes(type)) {
    const formatted =
      allowedTypes.length === 1
        ? `type "${allowedTypes[0]}"`
        : `one of types ${allowedTypes.map((t) => `"${t}"`).join(", ")}`
    return {
      message: `Pages under "${actualDir}/" must use ${formatted}, but found "${type}".`,
    }
  }

  return null
}

/** Returns the path in the folder the schema gives for the page's type, with a message, or the same path and no message when no move is needed. */
export function correctWikiPageRouting(
  relativePath: string,
  content: string,
  routing: WikiSchemaRouting,
): WikiSchemaRouteCorrection {
  const parsed = parseFrontmatter(content)
  const type = parsed.frontmatter?.type
  const normalizedPath = normalizeRelativePath(relativePath)
  if (typeof type !== "string" || !type.trim()) {
    return { path: normalizedPath, message: null }
  }

  const expectedDir = routing.typeDirs[type]
  const actualDir = dirname(normalizedPath)
  if (!expectedDir || actualDir === expectedDir) {
    return { path: normalizedPath, message: null }
  }

  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1)
  return {
    path: `${expectedDir}/${fileName}`,
    message: `Auto-routed page type "${type}" from "${actualDir}/" to "${expectedDir}/".`,
  }
}

/** Returns the page types whose folder is the page's folder. */
function allowedTypesForSchemaPath(
  relativePath: string,
  routing: WikiSchemaRouting,
): string[] {
  const actualDir = dirname(relativePath)
  const out: string[] = []
  for (const [type, dir] of Object.entries(routing.typeDirs)) {
    if (actualDir === dir) out.push(type)
  }
  return out
}

/** Uses forward slashes and removes leading slashes. */
function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\/+/, "")
}

/** Returns the folder part of a path, or "." if there is none. */
function dirname(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  const index = normalized.lastIndexOf("/")
  return index >= 0 ? normalized.slice(0, index) : "."
}

/** Removes slashes at the end. */
function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

/** Tells whether a folder from the schema is wiki/ or inside it, without empty, . or .. parts or characters Windows forbids. */
function isSafeWikiDirectory(value: string): boolean {
  const withoutTrailingSlash = stripTrailingSlash(value)
  const normalized = normalizeRelativePath(withoutTrailingSlash)
  if (normalized !== withoutTrailingSlash) return false
  if (normalized !== "wiki" && !normalized.startsWith("wiki/")) return false
  return normalized.split("/").every((segment) => (
    segment.length > 0 && segment !== "." && segment !== ".." && !/[<>:"|?*\\]/.test(segment)
  ))
}
