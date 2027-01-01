import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import ReactMarkdown from "react-markdown"
import { KNOWN_PROMPT_PLACEHOLDERS } from "@/lib/plugins/manifest"
import {
  loadPromptPlaceholderSamples,
  PROMPT_PLACEHOLDERS,
  remarkPromptPlaceholders,
  splitPromptPlaceholders,
} from "./prompt-placeholders"

describe("prompt-placeholders", () => {
  it("lists every known placeholder once, in a run or triage group", () => {
    expect(PROMPT_PLACEHOLDERS.map((p) => p.name)).toEqual([...KNOWN_PROMPT_PLACEHOLDERS])
    expect(PROMPT_PLACEHOLDERS.find((p) => p.name === "today")?.group).toBe("run")
    expect(PROMPT_PLACEHOLDERS.find((p) => p.name === "owner")?.group).toBe("triage")
  })

  it("gives a sample for every placeholder without a project", async () => {
    const samples = await loadPromptPlaceholderSamples()
    for (const name of KNOWN_PROMPT_PLACEHOLDERS) expect(typeof samples[name]).toBe("string")
    expect(samples.owner).toBe("the wiki owner")
    expect(samples.today).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(samples["verdict-format"]).toContain("Format:")
  })

  it("splits text into plain parts and placeholders, with null for unknown names", () => {
    expect(splitPromptPlaceholders("Hi {{ owner }}, see {{typo}}.", { owner: "Sam" })).toEqual([
      { type: "text", value: "Hi " },
      { type: "placeholder", name: "owner", value: "Sam" },
      { type: "text", value: ", see " },
      { type: "placeholder", name: "typo", value: null },
      { type: "text", value: "." },
    ])
  })

  it("marks filled and unknown placeholders in the preview, and leaves code alone", () => {
    const html = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        { remarkPlugins: [remarkPromptPlaceholders({ owner: "Sam", notes: "" }, "(empty)")] },
        "**For {{owner}}** {{notes}} {{typo}} `{{owner}}`",
      ),
    )
    expect(html).toContain('data-placeholder="owner"')
    expect(html).toContain(">Sam</span>")
    expect(html).toContain(">(empty)</span>")
    expect(html).toContain("text-destructive")
    expect(html).toContain("<code>{{owner}}</code>")
    expect(html).toContain("<strong>")
  })
})
