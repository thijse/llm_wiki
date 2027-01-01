import { describe, expect, it } from "vitest"
import { promptOverrides } from "./plugin-registry"

describe("promptOverrides", () => {
  it("drops prompts equal to the base text, ignoring line endings and outer spaces", () => {
    const base = { triage: "Sort the item.\nReply in JSON.", rewrite: "Rewrite it." }
    expect(promptOverrides({ triage: "Sort the item.\r\nReply in JSON.\n", rewrite: "Rewrite it shorter." }, base))
      .toEqual({ rewrite: "Rewrite it shorter." })
  })

  it("keeps prompts the base does not have", () => {
    expect(promptOverrides({ extra: "Text" }, {})).toEqual({ extra: "Text" })
  })
})
