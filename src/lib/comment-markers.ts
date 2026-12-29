/**
 * Hides parts of a page in the reader based on HTML comment markers such as `<!-- name:start -->`
 * and `<!-- name:end -->`. The user's rules decide, per marker name, whether the markers, the text
 * between them, or nothing is hidden. The page file itself is not changed.
 */
import type { Nodes, Parent, Root } from "mdast"

/** What the reader does with a `<!-- name:start -->` … `<!-- name:end -->` pair. */
export type CommentMarkerMode = "hide-content" | "hide-markers" | "show"

export interface CommentMarkerRule {
  /** Marker name; `*` matches any run of characters, e.g. `plugin:*`. */
  name: string
  mode: CommentMarkerMode
}

const MODES: readonly CommentMarkerMode[] = ["hide-content", "hide-markers", "show"]
const MARKER = /^<!--\s*(\S(?:.*\S)?)\s*:\s*(start|end)\s*-->$/i

/** Keeps only the saved rules that have a name and a known mode, with the name trimmed. */
export function normalizeCommentMarkerRules(value: unknown): CommentMarkerRule[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((rule) => {
    if (!rule || typeof rule !== "object") return []
    const { name, mode } = rule as Record<string, unknown>
    const trimmed = typeof name === "string" ? name.trim() : ""
    if (!trimmed || !MODES.includes(mode as CommentMarkerMode)) return []
    return [{ name: trimmed, mode: mode as CommentMarkerMode }]
  })
}

/** Reads the marker name and whether it starts or ends a section; returns null for other HTML. */
export function parseCommentMarker(html: string): { name: string; edge: "start" | "end" } | null {
  const match = MARKER.exec(html.trim())
  if (!match) return null
  return { name: match[1], edge: match[2].toLowerCase() as "start" | "end" }
}

/** True when the name fits the pattern, where `*` stands for any text. Ignores upper and lower case. */
function wildcardMatches(pattern: string, name: string): boolean {
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
  return new RegExp(`^${escaped.join(".*")}$`, "i").test(name)
}

/**
 * Mode for a marker name: an exact rule wins, then the matching wildcard
 * rule with the longest pattern; unmatched names are shown as they are.
 */
export function commentMarkerMode(name: string, rules: readonly CommentMarkerRule[]): CommentMarkerMode {
  const lower = name.toLowerCase()
  const exact = rules.find((rule) => !rule.name.includes("*") && rule.name.toLowerCase() === lower)
  if (exact) return exact.mode
  let best: CommentMarkerRule | undefined
  for (const rule of rules) {
    if (!rule.name.includes("*") || !wildcardMatches(rule.name, name)) continue
    if (!best || rule.name.length > best.name.length) best = rule
  }
  return best?.mode ?? "show"
}

/** The marker in a raw HTML node, or null when the node is not a marker. */
function markerOf(node: Nodes) {
  return node.type === "html" ? parseCommentMarker(node.value) : null
}

/**
 * Removes hidden markers, and the nodes between a start and end pair when the rule says so, from the
 * children of a node and from their children in turn.
 */
function hideMarkedChildren(parent: Parent, rules: readonly CommentMarkerRule[]): void {
  const children = parent.children as Nodes[]
  const kept: Nodes[] = []
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    const marker = markerOf(child)
    const mode = marker ? commentMarkerMode(marker.name, rules) : "show"
    if (!marker || mode === "show") {
      if ("children" in child) {
        const before = child.children.length
        hideMarkedChildren(child, rules)
        // A paragraph that only held hidden markers would render as an empty gap.
        if (child.type === "paragraph" && before > 0 && child.children.length === 0) continue
      }
      kept.push(child)
      continue
    }
    if (mode === "hide-content" && marker.edge === "start") {
      const end = children.findIndex((candidate, at) => {
        if (at <= index) return false
        const other = markerOf(candidate)
        return other?.edge === "end" && other.name.toLowerCase() === marker.name.toLowerCase()
      })
      // Without an end marker at the same level, only the start marker is hidden.
      if (end !== -1) index = end
    }
  }
  parent.children = kept as Parent["children"]
}

/**
 * Remark plugin that hides marker comments, or the content between a start
 * and end marker, according to the user's rules. Markers only pair up when
 * they are siblings, e.g. both on their own line or both in one paragraph.
 */
export function remarkCommentMarkers(rules: readonly CommentMarkerRule[] = []) {
  return (tree: Root) => {
    if (rules.length > 0) hideMarkedChildren(tree, rules)
  }
}
