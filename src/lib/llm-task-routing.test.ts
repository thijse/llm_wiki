import { describe, expect, it } from "vitest"
import { projectLlmProfile, resolveProjectLlmConfig, resolveTaskLlmConfig } from "./llm-task-routing"
import type { LlmConfig } from "@/stores/wiki-store"

const fallback: LlmConfig = {
  provider: "openai",
  apiKey: "global-key",
  model: "global-model",
  ollamaUrl: "http://localhost:11434",
  customEndpoint: "",
  maxContextSize: 128000,
}

describe("resolveTaskLlmConfig", () => {
  it("uses the active global config when no task override is selected", () => {
    expect(resolveTaskLlmConfig("chat", fallback, {}, {
      chatPresetId: null,
      ingestPresetId: null,
    })).toBe(fallback)
  })

  it("resolves chat and ingest from independent provider presets", () => {
    const configs = {
      openai: { apiKey: "chat-key", model: "gpt-4o-mini" },
      anthropic: { apiKey: "ingest-key", model: "claude-sonnet-4-6" },
    }
    const routing = { chatPresetId: "openai", ingestPresetId: "anthropic" }

    expect(resolveTaskLlmConfig("chat", fallback, configs, routing)).toMatchObject({
      provider: "openai",
      apiKey: "chat-key",
      model: "gpt-4o-mini",
    })
    expect(resolveTaskLlmConfig("ingest", fallback, configs, routing)).toMatchObject({
      provider: "anthropic",
      apiKey: "ingest-key",
      model: "claude-sonnet-4-6",
    })
  })

  it("falls back when a persisted preset id no longer exists", () => {
    expect(resolveTaskLlmConfig("ingest", fallback, {}, {
      chatPresetId: null,
      ingestPresetId: "removed-provider",
    })).toBe(fallback)
  })

  it("routes tasks through a user-defined custom provider", () => {
    const custom = [{ id: "custom-team", label: "Team Gateway" }]
    expect(resolveTaskLlmConfig(
      "chat",
      fallback,
      { "custom-team": { apiKey: "team-key", model: "team-model", baseUrl: "https://gateway.example/v1" } },
      { chatPresetId: "custom-team", ingestPresetId: null, chatRole: "heavy", roleProfiles: { heavy: { presetId: "custom-team" } } },
      undefined,
      custom,
    )).toMatchObject({
      provider: "custom",
      apiKey: "team-key",
      model: "team-model",
      customEndpoint: "https://gateway.example/v1",
    })
  })

  it("routes Chat and Ingest through their selected model roles", () => {
    const configs = {
      openai: { apiKey: "chat-key", model: "chat-model" },
      anthropic: { apiKey: "ingest-key", model: "ingest-model" },
    }
    const routing = {
      chatPresetId: null,
      ingestPresetId: null,
      chatRole: "medium" as const,
      ingestRole: "light" as const,
      roleProfiles: {
        medium: { presetId: "openai" },
        light: { presetId: "anthropic" },
      },
    }
    expect(resolveTaskLlmConfig("chat", fallback, configs, routing)).toMatchObject({
      provider: "openai", model: "chat-model",
    })
    expect(resolveTaskLlmConfig("ingest", fallback, configs, routing)).toMatchObject({
      provider: "anthropic", model: "ingest-model",
    })
  })
})

describe("thinking level set on a role", () => {
  const routing = (mode: "auto" | "off" | "low" | "high") => ({
    chatPresetId: null,
    ingestPresetId: null,
    chatRole: "heavy" as const,
    ingestRole: "light" as const,
    roleProfiles: { light: { presetId: null, reasoning: { mode } }, heavy: { presetId: null, reasoning: { mode } } },
  })
  const withProvider = { ...fallback, reasoning: { mode: "medium" as const }, ingestReasoning: { mode: "off" as const } }

  it("is used by ingest when the ingest role has one", () => {
    const resolved = resolveTaskLlmConfig("ingest", withProvider, {}, routing("high"))
    expect(resolved.ingestReasoning).toEqual({ mode: "high" })
    expect(resolved.reasoning).toEqual({ mode: "medium" })
  })

  it("is used by chat when the chat role has one", () => {
    const resolved = resolveTaskLlmConfig("chat", withProvider, {}, routing("low"))
    expect(resolved.reasoning).toEqual({ mode: "low" })
    expect(resolved.ingestReasoning).toEqual({ mode: "off" })
  })

  it("keeps the provider's setting when the role says auto", () => {
    expect(resolveTaskLlmConfig("ingest", withProvider, {}, routing("auto")).ingestReasoning).toEqual({ mode: "off" })
    expect(resolveTaskLlmConfig("chat", withProvider, {}, routing("auto")).reasoning).toEqual({ mode: "medium" })
  })
})

describe("resolveProjectLlmConfig", () => {
  it("does not duplicate API keys or custom headers into project profiles", () => {
    const profile = projectLlmProfile({
      ...fallback,
      customHeaders: { Authorization: "Bearer gateway-secret" },
    })
    expect(profile).not.toHaveProperty("apiKey")
    expect(profile).not.toHaveProperty("customHeaders")
  })

  it("keeps the global config when project overrides are disabled", () => {
    expect(resolveProjectLlmConfig(fallback, {}, {
      enabled: false,
      presetId: "anthropic",
      model: "project-model",
    })).toBe(fallback)
  })

  it("uses global credentials with a project-specific provider and model", () => {
    const resolved = resolveProjectLlmConfig(fallback, {
      anthropic: { apiKey: "shared-secret", model: "global-anthropic-model" },
    }, {
      enabled: true,
      presetId: "anthropic",
      model: "project-sonnet",
    })
    expect(resolved).toMatchObject({
      provider: "anthropic",
      apiKey: "shared-secret",
      model: "project-sonnet",
    })
  })

  it("supports a user-defined custom provider as a project override", () => {
    expect(resolveProjectLlmConfig(
      fallback,
      { "custom-team": { apiKey: "secret", baseUrl: "https://team.example/v1" } },
      { enabled: true, presetId: "custom-team", model: "project-model" },
      [{ id: "custom-team", label: "Team" }],
    )).toMatchObject({
      provider: "custom",
      apiKey: "secret",
      model: "project-model",
      customEndpoint: "https://team.example/v1",
    })
  })

  it("makes a project override take precedence over global task routing", () => {
    expect(resolveTaskLlmConfig(
      "chat",
      { ...fallback, provider: "anthropic", model: "project-sonnet" },
      { openai: { apiKey: "chat-key", model: "cheap-chat" } },
      { chatPresetId: "openai", ingestPresetId: null },
      { enabled: true, presetId: "anthropic", model: "project-sonnet" },
    )).toMatchObject({ provider: "anthropic", model: "project-sonnet" })
  })
})
