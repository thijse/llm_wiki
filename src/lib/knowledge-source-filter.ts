/**
 * Filters wiki pages by the source file they came from, and lists the sources that pages refer to.
 * Source names are compared loosely, so "./raw/sources/Notes.md" and "notes.md" count as the same source.
 */
import { normalizePath } from "@/lib/path-utils"

export interface SourceLinkedPage {
  sources: readonly string[]
}

/** Turns a source path into a lowercase key without a leading ./ or raw/sources/ part, for comparing sources. */
export function normalizeSourceIdentity(source: string): string {
  return normalizePath(source)
    .replace(/^\.\//, "")
    .replace(/^raw\/sources\//i, "")
    .toLowerCase()
}

/** Returns each source named by the pages once, as first written, sorted with numbers in natural order. */
export function listPageSourceIdentities<T extends SourceLinkedPage>(pages: readonly T[]): string[] {
  const identities = new Map<string, string>()
  for (const page of pages) {
    for (const source of page.sources) {
      const trimmed = source.trim()
      const key = normalizeSourceIdentity(trimmed)
      if (key && !identities.has(key)) identities.set(key, trimmed)
    }
  }
  return [...identities.values()].sort((a, b) => a.localeCompare(b, undefined, {
    numeric: true,
    sensitivity: "base",
  }))
}

/** Returns the pages that name the selected source, or all pages when no source is selected. */
export function filterPagesBySource<T extends SourceLinkedPage>(
  pages: readonly T[],
  selectedSource: string | null,
): T[] {
  if (!selectedSource) return [...pages]
  const selectedIdentity = normalizeSourceIdentity(selectedSource)
  return pages.filter((page) =>
    page.sources.some((source) => normalizeSourceIdentity(source) === selectedIdentity),
  )
}
