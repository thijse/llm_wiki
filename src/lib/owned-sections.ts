/**
 * Owned sections are parts of a wiki page between `<!-- owner:name:start -->` and `<!-- owner:name:end -->`
 * comments that belong to one writer, such as a plugin. This file keeps them safe when a model rewrites
 * the page, and tells whether a page asks automated writers to leave it alone.
 */
import { parseFrontmatter } from "./frontmatter"

export interface ExtractedOwnedSection {
  key: string
  placeholder: string
  block: string
}

const MARKER_COMMENT_RE = /<!--\s*([^>]+?)\s*-->/g

/** Reads a marker comment's section name and whether it starts or ends the section; null for other comments. */
function parseOwnedEdge(inner: string): { key: string; edge: "start" | "end" } | null {
  const trimmed = inner.trim()
  if (/^llm-wiki:recent-start$/i.test(trimmed)) return { key: "llm-wiki:recent", edge: "start" }
  if (/^llm-wiki:recent-end$/i.test(trimmed)) return { key: "llm-wiki:recent", edge: "end" }
  const startMatch = /^([^:\s]+:[^:\s]+):start$/i.exec(trimmed)
  if (startMatch) return { key: startMatch[1], edge: "start" }
  const endMatch = /^([^:\s]+:[^:\s]+):end$/i.exec(trimmed)
  if (endMatch) return { key: endMatch[1], edge: "end" }
  return null
}

/**
 * Removes marker comments that a model may have copied from a source document,
 * so a source can never claim an owned section or a "no agents" lock on a wiki page.
 */
export function stripOwnedSectionMarkers(content: string): string {
  return content.replace(MARKER_COMMENT_RE, (full, inner: string) => {
    const trimmed = inner.trim()
    if (/^llm-wiki:(?:embedded-images|no-agents)$/i.test(trimmed)) return ""
    if (parseOwnedEdge(trimmed)) return ""
    return full
  })
}

/**
 * Replaces each owned section in an existing page with a short placeholder
 * before sending the page to the merge model.
 */
export function extractOwnedSections(content: string): {
  stripped: string
  sections: ExtractedOwnedSection[]
} {
  const comments: Array<{ start: number; end: number; inner: string }> = []
  for (const match of content.matchAll(MARKER_COMMENT_RE)) {
    if (match.index === undefined) continue
    comments.push({
      start: match.index,
      end: match.index + match[0].length,
      inner: match[1],
    })
  }

  const spans: Array<{ key: string; start: number; end: number }> = []
  for (let i = 0; i < comments.length; i += 1) {
    const comment = comments[i]
    if (/^llm-wiki:embedded-images$/i.test(comment.inner.trim())) {
      spans.push({
        key: "llm-wiki:embedded-images",
        start: comment.start,
        end: content.length,
      })
      break
    }
    const edge = parseOwnedEdge(comment.inner)
    if (edge?.edge === "start") {
      const endIndex = comments.findIndex((other, idx) => {
        if (idx <= i) return false
        const otherEdge = parseOwnedEdge(other.inner)
        return otherEdge?.edge === "end" && otherEdge.key === edge.key
      })
      if (endIndex !== -1) {
        spans.push({
          key: edge.key,
          start: comment.start,
          end: comments[endIndex].end,
        })
        i = endIndex
      }
    }
  }

  if (spans.length === 0) return { stripped: content, sections: [] }

  const sections: ExtractedOwnedSection[] = []
  let out = ""
  let cursor = 0
  spans.forEach((span, index) => {
    const placeholder = `<!-- llm-wiki-owned:${index} -->`
    out += content.slice(cursor, span.start)
    out += placeholder
    sections.push({
      key: span.key,
      placeholder,
      block: content.slice(span.start, span.end),
    })
    cursor = span.end
  })
  out += content.slice(cursor)
  return { stripped: out, sections }
}

/**
 * Puts owned sections back at their placeholders, or at the end of the page
 * if the model dropped the placeholder.
 */
export function restoreOwnedSections(
  merged: string,
  sections: readonly ExtractedOwnedSection[],
): string {
  if (sections.length === 0) return merged
  let out = merged
  const missing: string[] = []
  for (const sec of sections) {
    if (out.includes(sec.placeholder)) {
      out = out.replace(sec.placeholder, () => sec.block)
    } else if (!out.includes(sec.block)) {
      missing.push(sec.block)
    }
  }
  if (missing.length > 0) {
    const hadNewline = out.endsWith("\n")
    out = `${out.trimEnd()}\n\n${missing.join("\n\n")}${hadNewline ? "\n" : ""}`
  }
  return out
}

export interface OwnedSectionClash {
  key: string
  kept: string
  dropped: string
}

/**
 * For a merge of several pages into one: appends every owned section of `sources` that the
 * merged page lost. When two pages hold different versions of the same section, the merged
 * page keeps the first one (its own, then the sources in order) and the other is reported.
 */
export function carryOwnedSections(
  merged: string,
  sources: readonly string[],
): { content: string; clashes: OwnedSectionClash[] } {
  const kept = new Map(extractOwnedSections(merged).sections.map((s) => [s.key, s.block]))
  const clashes: OwnedSectionClash[] = []
  const missing: string[] = []
  for (const source of sources) {
    for (const sec of extractOwnedSections(source).sections) {
      const existing = kept.get(sec.key)
      if (existing === undefined) {
        kept.set(sec.key, sec.block)
        missing.push(sec.block)
      } else if (existing !== sec.block && !clashes.some((c) => c.key === sec.key && c.dropped === sec.block)) {
        clashes.push({ key: sec.key, kept: existing, dropped: sec.block })
      }
    }
  }
  if (missing.length === 0) return { content: merged, clashes }
  const hadNewline = merged.endsWith("\n")
  const content = `${merged.trimEnd()}\n\n${missing.join("\n\n")}${hadNewline ? "\n" : ""}`
  return { content, clashes }
}

/**
 * Returns true when an existing page asks automated writers (or ingest) not to edit it.
 */
export function isProtectedFromIngest(content: string): boolean {
  if (/<!--\s*llm-wiki:no-agents\s*-->/i.test(content)) return true
  const { frontmatter } = parseFrontmatter(content)
  const raw = frontmatter?.protected_from
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []
  return list.some((entry) => {
    const trimmed = String(entry).trim()
    return trimmed === "all" || trimmed === "ingest"
  })
}
