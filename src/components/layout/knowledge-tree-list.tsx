/**
 * The scrolling list used by the knowledge tree in the left panel.
 * To stay fast with thousands of pages, it only creates the rows close to the visible part of the list.
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { rowsToRender, visibleRowRange } from "./knowledge-tree-window"

const ROW_HEIGHT_REM = 1.75
const OVERSCAN_ROWS = 10

/** Scrolling list that only mounts the fixed-height rows near the viewport. */
export function KnowledgeTreeList<Row extends { key: string }>({
  header,
  rows,
  renderRow,
}: {
  header: ReactNode
  rows: readonly Row[]
  renderRow: (row: Row) => ReactNode
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState({ start: 0, end: 0 })
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const rowCount = rows.length
  const focusedIndex = useMemo(() => (
    focusedKey === null ? -1 : rows.findIndex((row) => row.key === focusedKey)
  ), [rows, focusedKey])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const list = listRef.current
    const header = headerRef.current
    if (!viewport || !list || !header) return

    let listTop = 0
    let viewportHeight = 0
    let rowHeight = 1
    let frame: number | null = null

    const updateRange = () => {
      const { start, end } = visibleRowRange({
        scrollTop: viewport.scrollTop,
        listTop,
        viewportHeight,
        rowHeight,
        rowCount,
        overscan: OVERSCAN_ROWS,
      })
      setRange((previous) => previous.start === start && previous.end === end ? previous : { start, end })
    }

    const scheduleUpdate = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        updateRange()
      })
    }

    const measure = () => {
      const rect = list.getBoundingClientRect()
      listTop = rect.top - viewport.getBoundingClientRect().top + viewport.scrollTop
      viewportHeight = viewport.clientHeight
      // Measured rather than computed from rem, because interface zoom scales rem.
      rowHeight = rowCount > 0 ? rect.height / rowCount : 1
      updateRange()
    }

    const resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(viewport)
    resizeObserver.observe(header)
    resizeObserver.observe(list)
    viewport.addEventListener("scroll", scheduleUpdate, { passive: true })
    measure()
    return () => {
      resizeObserver.disconnect()
      viewport.removeEventListener("scroll", scheduleUpdate)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [rowCount])

  return (
    <ScrollArea className="h-full" viewportRef={viewportRef}>
      <div className="p-2">
        <div ref={headerRef}>{header}</div>
        <div
          ref={listRef}
          className="relative [overflow-anchor:none]"
          style={{ height: `${rowCount * ROW_HEIGHT_REM}rem` }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(null)
          }}
        >
          {rowsToRender(rows, range, focusedIndex).map(({ row, index }) => (
            <div
              key={row.key}
              className="absolute inset-x-0"
              style={{ top: `${index * ROW_HEIGHT_REM}rem`, height: `${ROW_HEIGHT_REM}rem` }}
              onFocus={() => setFocusedKey(row.key)}
            >
              {renderRow(row)}
            </div>
          ))}
        </div>
      </div>
    </ScrollArea>
  )
}
