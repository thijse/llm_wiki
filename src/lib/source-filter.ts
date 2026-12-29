/**
 * Hides files from the raw sources tree that should not be shown or ingested:
 * system leftovers such as `.DS_Store`, and settings files inside AI tool
 * folders such as `.claude` or `.cursor`, which may hold keys or tokens.
 */
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"

const HIDDEN_SOURCE_ENTRY_NAMES = new Set([".cache", ".DS_Store"])
const SENSITIVE_CONFIG_EXTENSIONS = new Set(["env", "json", "toml", "yaml", "yml", "xml"])
const SENSITIVE_CONFIG_DIR_NAMES = new Set([
  ".claude",
  ".codex",
  ".cursor",
  ".gemini",
  ".mcp",
])

/** True for `.cache` and `.DS_Store`, which are never shown as sources. */
export function isHiddenRawSourceEntryName(name: string): boolean {
  return HIDDEN_SOURCE_ENTRY_NAMES.has(name)
}

/** Returns a copy of the tree without hidden entries and sensitive settings files; folders left empty are dropped too. */
export function filterRawSourceTree(nodes: FileNode[]): FileNode[] {
  return nodes
    .filter((node) =>
      !isHiddenRawSourceEntryName(node.name) &&
      (node.is_dir || !isSensitiveConfigSourceFile(node.path))
    )
    .map((node) => {
      if (!node.is_dir) return node
      return { ...node, children: filterRawSourceTree(node.children ?? []) }
    })
    .filter((node) => !node.is_dir || (node.children && node.children.length > 0))
}

/** True for a settings file (such as .env, .json or .yaml) anywhere inside an AI tool folder such as `.claude` or `.mcp`. */
export function isSensitiveConfigSourceFile(path: string): boolean {
  const parts = normalizePath(path).split("/").filter(Boolean)
  const name = parts[parts.length - 1] ?? ""
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : ""
  return Boolean(
    ext &&
      SENSITIVE_CONFIG_EXTENSIONS.has(ext) &&
      parts.some((part) => SENSITIVE_CONFIG_DIR_NAMES.has(part.toLowerCase())),
  )
}
