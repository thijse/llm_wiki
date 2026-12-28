import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  commentMarkerMode,
  normalizeCommentMarkerRules,
  parseCommentMarker,
  remarkCommentMarkers,
  type CommentMarkerRule,
} from "./comment-markers"

function render(markdown: string, rules: CommentMarkerRule[]): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, [remarkCommentMarkers, rules]] }, markdown),
  )
}

const PAGE = [
  "# Page",
  "",
  "<!-- directory:profile:start -->",
  "**Directory:** Team A",
  "<!-- directory:profile:end -->",
  "",
  "Body text.",
  "",
  "<!-- directory:sources:start -->",
  "## Sources by date",
  "",
  "- [[a]]",
  "<!-- directory:sources:end -->",
].join("\n")

describe("parseCommentMarker", () => {
  it("reads the name and edge of start and end markers", () => {
    expect(parseCommentMarker("<!-- directory:sources:start -->")).toEqual({ name: "directory:sources", edge: "start" })
    expect(parseCommentMarker("  <!--notes:END-->\n")).toEqual({ name: "notes", edge: "end" })
    expect(parseCommentMarker("<!-- my notes : start -->")).toEqual({ name: "my notes", edge: "start" })
  })

  it("ignores other comments and HTML", () => {
    expect(parseCommentMarker("<!-- a note -->")).toBeNull()
    expect(parseCommentMarker("<!-- :start -->")).toBeNull()
    expect(parseCommentMarker("<!-- a:start --> trailing")).toBeNull()
    expect(parseCommentMarker("<div>a:start</div>")).toBeNull()
  })
})

describe("commentMarkerMode", () => {
  const rules: CommentMarkerRule[] = [
    { name: "directory:*", mode: "hide-markers" },
    { name: "directory:sources*", mode: "hide-content" },
    { name: "DIRECTORY:DEBUG", mode: "show" },
  ]

  it("prefers an exact rule, then the longest wildcard, ignoring case", () => {
    expect(commentMarkerMode("directory:debug", rules)).toBe("show")
    expect(commentMarkerMode("directory:sources", rules)).toBe("hide-content")
    expect(commentMarkerMode("directory:profile", rules)).toBe("hide-markers")
  })

  it("shows markers that no rule matches", () => {
    expect(commentMarkerMode("other:thing", rules)).toBe("show")
    expect(commentMarkerMode("xdirectory:a", rules)).toBe("show")
    expect(commentMarkerMode("anything", [])).toBe("show")
  })

  it("treats regex characters in names literally", () => {
    expect(commentMarkerMode("a.b", [{ name: "a.b", mode: "hide-content" }])).toBe("hide-content")
    expect(commentMarkerMode("axb", [{ name: "a.*", mode: "hide-content" }])).toBe("show")
  })
})

describe("normalizeCommentMarkerRules", () => {
  it("keeps valid rules in order and trims names", () => {
    expect(normalizeCommentMarkerRules([
      { name: " a ", mode: "show" },
      { name: "", mode: "show" },
      { name: "b", mode: "hide" },
      null,
      { name: "c", mode: "hide-content" },
    ])).toEqual([{ name: "a", mode: "show" }, { name: "c", mode: "hide-content" }])
    expect(normalizeCommentMarkerRules(undefined)).toEqual([])
    expect(normalizeCommentMarkerRules("x")).toEqual([])
  })
})

describe("remarkCommentMarkers", () => {
  it("shows marker comments as text when there are no rules", () => {
    expect(render(PAGE, [])).toContain("&lt;!-- directory:profile:start --&gt;")
  })

  it("hides the content between markers", () => {
    const html = render(PAGE, [{ name: "directory:sources", mode: "hide-content" }])
    expect(html).not.toContain("Sources by date")
    expect(html).not.toContain("directory:sources")
    expect(html).toContain("Body text.")
    expect(html).toContain("Team A")
    expect(html).toContain("&lt;!-- directory:profile:start --&gt;")
  })

  it("hides only the marker comments", () => {
    const html = render(PAGE, [{ name: "directory:*", mode: "hide-markers" }])
    expect(html).not.toContain("&lt;!--")
    expect(html).toContain("Team A")
    expect(html).toContain("Sources by date")
  })

  it("leaves markers in place for a show rule that overrides a wildcard", () => {
    const html = render(PAGE, [
      { name: "directory:*", mode: "hide-content" },
      { name: "directory:profile", mode: "show" },
    ])
    expect(html).toContain("&lt;!-- directory:profile:start --&gt;")
    expect(html).toContain("Team A")
    expect(html).not.toContain("Sources by date")
  })

  it("hides inline content between markers inside a paragraph", () => {
    const html = render("Keep <!-- x:start -->secret<!-- x:end --> this.", [{ name: "x", mode: "hide-content" }])
    expect(html).toBe("<p>Keep  this.</p>")
  })

  it("drops a paragraph that only held hidden markers", () => {
    const html = render("A\n\n<!-- x:start --> <!-- x:end -->\n\nB", [{ name: "x", mode: "hide-markers" }])
    expect(html).not.toContain("<p></p>")
  })

  it("hides only the start marker when no end marker follows at the same level", () => {
    const html = render("<!-- x:start -->\n\nStill visible", [{ name: "x", mode: "hide-content" }])
    expect(html).toBe("<p>Still visible</p>")
  })

  it("hides markers and content nested in list items", () => {
    const html = render("- item\n\n  <!-- x:start -->\n  hidden\n  <!-- x:end -->\n- next", [{ name: "x", mode: "hide-content" }])
    expect(html).not.toContain("hidden")
    expect(html).toContain("next")
  })

  it("does not touch markers shown as code", () => {
    const markdown = "Use `<!-- x:start -->` like this:\n\n```\n<!-- x:start -->\ncode\n<!-- x:end -->\n```"
    const html = render(markdown, [{ name: "x", mode: "hide-content" }])
    expect(html).toContain("<code>&lt;!-- x:start --&gt;</code>")
    expect(html).toContain("code\n&lt;!-- x:end --&gt;")
  })
})
