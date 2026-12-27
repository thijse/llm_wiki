import { describe, expect, it } from "vitest"
import type { TFunction } from "i18next"
import { getDeepResearchConfigurationMessage } from "./research-source-feedback"

const t = ((key: string, options?: { provider?: string }) =>
  options?.provider ? `${key}:${options.provider}` : key) as unknown as TFunction

describe("getDeepResearchConfigurationMessage", () => {
  it("returns nothing when Deep Research can run", () => {
    expect(getDeepResearchConfigurationMessage({ provider: "tavily", apiKey: "key" }, t)).toBeNull()
  })

  it("names the provider by its label when its key or URL is missing", () => {
    expect(getDeepResearchConfigurationMessage({ provider: "brave", apiKey: "" }, t))
      .toBe("research.providerMissingApiKey:Brave Search")
    expect(getDeepResearchConfigurationMessage({ provider: "searxng", apiKey: "", searXngUrl: "" }, t))
      .toBe("research.providerMissingUrl:SearXNG")
  })

  it("has a message for every other problem", () => {
    const anyTxtOff = { enabled: false, endpoint: "" }
    expect(getDeepResearchConfigurationMessage({ provider: "none", apiKey: "" }, t))
      .toBe("research.noWebProvider")
    expect(getDeepResearchConfigurationMessage(
      { provider: "none", apiKey: "", deepResearchSource: "anytxt", anyTxt: anyTxtOff },
      t,
    )).toBe("research.anyTxtNotConfigured")
    expect(getDeepResearchConfigurationMessage(
      { provider: "none", apiKey: "", deepResearchSource: "both", anyTxt: anyTxtOff },
      t,
    )).toBe("research.notConfigured")
  })
})
