/**
 * The order in which files and folders appear in file trees: folders first,
 * then names in natural order, so "file 2" comes before "file 10".
 */
import type { FileNode } from "@/types/wiki"
import { naturalCompare } from "@/lib/natural-sort"

/** Sort comparison that puts folders before files and then compares names in natural order. */
export function compareFileNodes(a: FileNode, b: FileNode): number {
  if (a.is_dir && !b.is_dir) return -1
  if (!a.is_dir && b.is_dir) return 1
  return naturalCompare(a.name, b.name)
}

/** Returns a sorted copy of one tree level; the input list is not changed. */
export function sortFileNodes(nodes: readonly FileNode[]): FileNode[] {
  return [...nodes].sort(compareFileNodes)
}

/** Walks the whole tree in display order and returns only the files, without folders. */
export function flattenFilesNaturally(nodes: readonly FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of sortFileNodes(nodes)) {
    if (node.is_dir && node.children) {
      files.push(...flattenFilesNaturally(node.children))
    } else if (!node.is_dir) {
      files.push(node)
    }
  }
  return files
}
