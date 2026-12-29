/** Helpers for updating the file tree shown in the sidebar without rebuilding it completely. */
import type { FileNode } from "@/types/wiki"

export interface ReplaceNodeChildrenResult {
  nodes: FileNode[]
  matched: boolean
}

/**
 * Returns a copy of the tree in which the folder at `path` gets new children, for example after it was loaded.
 * Reports whether the folder was found; if not, the original tree is returned unchanged.
 */
export function replaceNodeChildren(
  nodes: FileNode[],
  path: string,
  children: FileNode[],
): ReplaceNodeChildrenResult {
  let matched = false
  const next = nodes.map((node) => {
    if (node.path === path) {
      matched = true
      return { ...node, children }
    }
    if (node.children) {
      const result = replaceNodeChildren(node.children, path, children)
      if (result.matched) {
        matched = true
        return { ...node, children: result.nodes }
      }
    }
    return node
  })
  return { nodes: matched ? next : nodes, matched }
}
