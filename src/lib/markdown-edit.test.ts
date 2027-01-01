import { describe, expect, it } from "vitest"
import { insertText, toggleLinePrefix, wrapSelection } from "./markdown-edit"

describe("markdown-edit", () => {
  it("wraps the selection, or a placeholder when nothing is selected, and selects the inner text", () => {
    expect(wrapSelection("say hello now", 4, 9, "**", "**", "bold")).toEqual({ text: "say **hello** now", start: 6, end: 11 })
    expect(wrapSelection("ab", 1, 1, "`", "`", "code")).toEqual({ text: "a`code`b", start: 2, end: 6 })
  })

  it("adds a line prefix to every selected line and replaces another block prefix", () => {
    const text = "intro\none\n# two\nthree"
    const result = toggleLinePrefix(text, 7, 13, "- ")
    expect(result.text).toBe("intro\n- one\n- two\nthree")
    expect(result.text.slice(result.start, result.end)).toBe("- one\n- two")
  })

  it("removes the prefix when every selected line has it, and numbers lists by position", () => {
    expect(toggleLinePrefix("- a\n- b", 0, 7, "- ").text).toBe("a\nb")
    expect(toggleLinePrefix("a\nb\nc", 0, 5, (i) => `${i + 1}. `).text).toBe("1. a\n2. b\n3. c")
    expect(toggleLinePrefix("1. a\n2. b", 0, 9, (i) => `${i + 1}. `).text).toBe("a\nb")
  })

  it("works on the cursor's line when nothing is selected, and on an empty text", () => {
    expect(toggleLinePrefix("one\ntwo", 5, 5, "> ").text).toBe("one\n> two")
    expect(toggleLinePrefix("", 0, 0, "## ").text).toBe("## ")
  })

  it("inserts text over the selection and puts the cursor after it", () => {
    expect(insertText("Hi NAME!", 3, 7, "{{owner}}")).toEqual({ text: "Hi {{owner}}!", start: 12, end: 12 })
  })
})
