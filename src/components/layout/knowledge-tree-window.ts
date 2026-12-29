/**
 * Helpers for the knowledge list in the sidebar, which can hold many pages. They turn the grouped pages and
 * raw sources into a flat list of equal-height rows, and work out which rows are visible for a scroll
 * position, so only those rows need to be drawn.
 */
export interface RowRange {
  start: number
  end: number
}

export type KnowledgeRow<Page, Source> =
  | { kind: "group"; key: string; type: string | null; count: number; expanded: boolean }
  | { kind: "page"; key: string; page: Page }
  | { kind: "source"; key: string; file: Source }

/**
 * Flattens the sidebar into fixed-height rows: one header per page type
 * (pages follow when expanded), then the raw sources group (`type: null`).
 */
export function buildKnowledgeRows<Page extends { path: string }, Source extends { path: string }>(
  groups: ReadonlyArray<readonly [string, readonly Page[]]>,
  expandedTypes: ReadonlySet<string>,
  rawSources: readonly Source[],
  rawSourcesExpanded: boolean,
): KnowledgeRow<Page, Source>[] {
  const rows: KnowledgeRow<Page, Source>[] = []
  for (const [type, pages] of groups) {
    const expanded = expandedTypes.has(type)
    rows.push({ kind: "group", key: `type:${type}`, type, count: pages.length, expanded })
    if (expanded) {
      for (const page of pages) rows.push({ kind: "page", key: `page:${page.path}`, page })
    }
  }
  if (rawSources.length > 0) {
    rows.push({ kind: "group", key: "raw-sources", type: null, count: rawSources.length, expanded: rawSourcesExpanded })
    if (rawSourcesExpanded) {
      for (const file of rawSources) rows.push({ kind: "source", key: `source:${file.path}`, file })
    }
  }
  return rows
}

/**
 * Rows to render for a scroll position, plus `overscan` rows on each side.
 * `listTop` is the list's offset inside the scrolled content.
 */
export function visibleRowRange(view: {
  scrollTop: number
  listTop: number
  viewportHeight: number
  rowHeight: number
  rowCount: number
  overscan: number
}): RowRange {
  const { rowCount, overscan } = view
  const rowHeight = Math.max(1, view.rowHeight)
  const top = view.scrollTop - view.listTop
  const firstVisible = Math.floor(top / rowHeight)
  const endVisible = Math.ceil((top + view.viewportHeight) / rowHeight)
  const start = Math.max(0, Math.min(rowCount, firstVisible - overscan))
  const end = Math.max(start, Math.min(rowCount, endVisible + overscan))
  return { start, end }
}

/**
 * The rows in `range`, plus the focused row when it is scrolled out of the
 * range, so keyboard focus is not lost when its element would unmount.
 */
export function rowsToRender<Row>(
  rows: readonly Row[],
  range: RowRange,
  focusedIndex: number,
): Array<{ row: Row; index: number }> {
  const visible = rows.slice(range.start, range.end).map((row, offset) => ({ row, index: range.start + offset }))
  if (focusedIndex < 0 || focusedIndex >= rows.length) return visible
  if (focusedIndex < range.start) visible.unshift({ row: rows[focusedIndex], index: focusedIndex })
  else if (focusedIndex >= range.end) visible.push({ row: rows[focusedIndex], index: focusedIndex })
  return visible
}
