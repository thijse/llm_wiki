import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  getDeepResearchConfigurationIssue,
  getSearchProviderConfigurationIssue,
  hasConfiguredDeepResearchSources,
  hasConfiguredSearchProvider,
  resolveSearchConfig,
  selectSearchProvider,
  toggleSearchProvider,
  webSearch,
} from "./web-search"

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

describe("webSearch", () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it("delegates provider search to the Rust backend command", async () => {
    invokeMock.mockResolvedValueOnce([
      { title: "A", url: "https://example.com/a", snippet: "Alpha", source: "web" },
    ])

    const out = await webSearch("alpha", { provider: "tavily", apiKey: "tvly" }, 3)

    expect(invokeMock).toHaveBeenCalledWith("web_search", {
      query: "alpha",
      maxResults: 3,
      config: expect.objectContaining({
        provider: "tavily",
        apiKey: "tvly",
      }),
    })
    expect(out).toEqual([
      { title: "A", url: "https://example.com/a", snippet: "Alpha", source: "web" },
    ])
  })

  it("passes provider-specific config to Rust", async () => {
    invokeMock.mockResolvedValueOnce([])

    await webSearch(
      "ai policy",
      {
        provider: "serpapi",
        apiKey: "",
        providerConfigs: {
          tavily: { apiKey: "tavily-key" },
          serpapi: { apiKey: "serp-key", serpApiEngine: "google_news" },
        },
      },
      5,
    )

    expect(invokeMock).toHaveBeenCalledWith("web_search", {
      query: "ai policy",
      maxResults: 5,
      config: expect.objectContaining({
        provider: "serpapi",
        apiKey: "serp-key",
        serpApiEngine: "google_news",
      }),
    })
  })

  it("requires a configured search provider and key", async () => {
    await expect(webSearch("x", { provider: "none", apiKey: "" }, 5))
      .rejects.toThrow("Web search not configured")
    await expect(webSearch("x", { provider: "serpapi", apiKey: "" }, 5))
      .rejects.toThrow("Add an API key for the selected search provider")
    await expect(webSearch("x", { provider: "bocha", apiKey: "" }, 5))
      .rejects.toThrow("Add an API key for the selected search provider")
    await expect(webSearch("x", { provider: "searxng", apiKey: "" }, 5))
      .rejects.toThrow("Add a SearXNG instance URL")
    await expect(webSearch("x", { provider: "ollama", apiKey: "" }, 5))
      .rejects.toThrow("Ollama Web Search API requires an Ollama API key")
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("resolves and forwards a stored Bocha provider key", async () => {
    invokeMock.mockResolvedValueOnce([])

    await webSearch("阿里巴巴 ESG 报告", {
      provider: "bocha",
      apiKey: "",
      providerConfigs: {
        bocha: { apiKey: "bocha-key" },
      },
    }, 12)

    expect(invokeMock).toHaveBeenCalledWith("web_search", {
      query: "阿里巴巴 ESG 报告",
      maxResults: 12,
      config: expect.objectContaining({
        provider: "bocha",
        apiKey: "bocha-key",
      }),
    })
  })

  it("treats key-free providers as configured", () => {
    expect(hasConfiguredSearchProvider({ provider: "searxng", apiKey: "", searXngUrl: "http://localhost:8080" })).toBe(true)
    expect(hasConfiguredSearchProvider({ provider: "firecrawl", apiKey: "" })).toBe(true)
  })

  it("does not leak a stale top-level Ollama URL into non-Ollama providers", () => {
    const resolved = resolveSearchConfig({
      provider: "firecrawl",
      apiKey: "",
      ollamaUrl: "http://localhost:11434",
    })

    expect(resolved.provider).toBe("firecrawl")
    expect(resolved.ollamaUrl).toBe("https://ollama.com")
  })

  it("tracks Deep Research source configuration independently from the active web provider", () => {
    expect(hasConfiguredDeepResearchSources({
      provider: "none",
      apiKey: "",
      deepResearchSource: "anytxt",
      anyTxt: { enabled: true, endpoint: "http://127.0.0.1:9920" },
    })).toBe(true)
    expect(hasConfiguredDeepResearchSources({
      provider: "none",
      apiKey: "",
      deepResearchSource: "both",
      anyTxt: { enabled: false, endpoint: "" },
    })).toBe(false)
  })

  it("does not activate an unconfigured provider over a configured provider", () => {
    const current = {
      provider: "tavily" as const,
      apiKey: "tavily-key",
      providerConfigs: {
        tavily: { apiKey: "tavily-key" },
        serpapi: { serpApiEngine: "google" as const },
      },
      deepResearchSource: "web" as const,
    }

    expect(toggleSearchProvider(current, "serpapi")).toEqual({
      ok: false,
      issue: { kind: "missing-api-key", provider: "serpapi" },
    })
    expect(resolveSearchConfig(current).provider).toBe("tavily")
  })

  it("turns a configured provider on without carrying over the previous key", () => {
    const result = toggleSearchProvider({
      provider: "tavily",
      apiKey: "tavily-key",
      providerConfigs: { tavily: { apiKey: "tavily-key" }, brave: { apiKey: "brave-key" } },
    }, "brave")
    expect(result.ok && result.config.provider).toBe("brave")
    expect(result.ok && result.config.apiKey).toBe("brave-key")
  })

  it("explains which selected provider is incomplete", () => {
    expect(getDeepResearchConfigurationIssue({
      provider: "serpapi",
      apiKey: "",
      providerConfigs: {
        tavily: { apiKey: "tavily-key" },
        serpapi: { serpApiEngine: "google" },
      },
      deepResearchSource: "web",
    })).toEqual({ kind: "missing-api-key", provider: "serpapi" })
  })

  it("names what each provider still needs", () => {
    expect(getSearchProviderConfigurationIssue({ provider: "none", apiKey: "" }))
      .toEqual({ kind: "no-provider" })
    expect(getSearchProviderConfigurationIssue({ provider: "searxng", apiKey: "", searXngUrl: "  " }))
      .toEqual({ kind: "missing-url", provider: "searxng" })
    expect(getSearchProviderConfigurationIssue({ provider: "tavily", apiKey: " " }))
      .toEqual({ kind: "missing-api-key", provider: "tavily" })
    expect(getSearchProviderConfigurationIssue({ provider: "firecrawl", apiKey: "" })).toBeNull()
    expect(getSearchProviderConfigurationIssue({ provider: "tavily", apiKey: "key" })).toBeNull()
  })

  it("selects a provider with its own saved settings", () => {
    const config = {
      provider: "tavily" as const,
      apiKey: "tavily-key",
      providerConfigs: {
        tavily: { apiKey: "tavily-key" },
        searxng: { searXngUrl: "https://search.example.com", searXngCategories: ["news"] },
      },
    }
    const searxng = selectSearchProvider(config, "searxng")
    expect(searxng.provider).toBe("searxng")
    expect(searxng.apiKey).toBe("")
    expect(searxng.searXngUrl).toBe("https://search.example.com")
    expect(searxng.searXngCategories).toEqual(["news"])

    const unset = selectSearchProvider(config, "brave")
    expect(unset.provider).toBe("brave")
    expect(unset.apiKey).toBe("")

    expect(selectSearchProvider(config, "none").provider).toBe("none")
  })

  it("turns the active provider off when it is toggled again", () => {
    const result = toggleSearchProvider({ provider: "tavily", apiKey: "tavily-key" }, "tavily")
    expect(result.ok && result.config.provider).toBe("none")
  })

  it("explains Deep Research problems for AnyTXT and for both sources", () => {
    const anyTxtOff = { enabled: false, endpoint: "" }
    expect(getDeepResearchConfigurationIssue({
      provider: "tavily",
      apiKey: "key",
      deepResearchSource: "anytxt",
      anyTxt: anyTxtOff,
    })).toEqual({ kind: "anytxt-not-configured" })
    expect(getDeepResearchConfigurationIssue({
      provider: "none",
      apiKey: "",
      deepResearchSource: "both",
      anyTxt: anyTxtOff,
    })).toEqual({ kind: "no-sources-configured" })
    // With both sources, a half-set-up web provider is named, not hidden.
    expect(getDeepResearchConfigurationIssue({
      provider: "tavily",
      apiKey: "",
      deepResearchSource: "both",
      anyTxt: anyTxtOff,
    })).toEqual({ kind: "missing-api-key", provider: "tavily" })
    expect(getDeepResearchConfigurationIssue({
      provider: "tavily",
      apiKey: "",
      deepResearchSource: "both",
      anyTxt: { enabled: true, endpoint: "http://127.0.0.1:9920" },
    })).toBeNull()
  })
})