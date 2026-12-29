/**
 * The wiki's own instructions for the AI: `schema.md` (page types, folders, frontmatter) and
 * `purpose.md` (what the wiki is for). New projects keep both in the project root; some older
 * projects have them under `wiki/`, which is still read when the root file is missing.
 */
import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

export type ProjectInstructionFile = "schema.md" | "purpose.md"

/** The path of the instruction file in the project root. */
export function projectInstructionPath(projectPath: string, file: ProjectInstructionFile): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${file}`
}

/** The file's text, or an empty string when it cannot be read. */
async function readOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path)
  } catch {
    // A missing file means the project has no such instructions.
    return ""
  }
}

/** The text of the file, from the project root or else the legacy `wiki/` copy; "" when neither exists. */
export async function readProjectInstructionFile(
  projectPath: string,
  file: ProjectInstructionFile,
): Promise<string> {
  const root = await readOrEmpty(projectInstructionPath(projectPath, file))
  if (root.trim()) return root
  return readOrEmpty(`${normalizePath(projectPath).replace(/\/+$/, "")}/wiki/${file}`)
}
