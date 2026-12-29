/**
 * Decides which thinking (reasoning) settings each model provider and model
 * accepts, so the settings screen only offers valid choices. It also corrects
 * a saved setting that no longer fits after the user changed model or provider.
 */
import type { LlmConfig, ReasoningConfig, ReasoningMode } from "@/stores/wiki-store"

export interface ReasoningCapabilities {
  modes: readonly ReasoningMode[]
  customBudgetRange: { min: number; max: number }
  /** A saved mode can outlive a model/provider change. Normalize it before
   * building the wire payload so stale settings cannot create invalid calls. */
  normalize(requested: ReasoningConfig): ReasoningConfig
}

const AUTO_ONLY = ["auto"] as const
const OPENAI_LEVELS = ["auto", "low", "medium", "high"] as const
const OPENAI_FUTURE_LEVELS = ["auto", "off", "low", "medium", "high", "max"] as const
const BUDGET_LEVELS = ["auto", "off", "low", "medium", "high", "max", "custom"] as const
const THINKING_REQUIRED_BUDGETS = ["auto", "low", "medium", "high", "max", "custom"] as const
const THINKING_REQUIRED_LEVELS = ["auto", "low", "medium", "high", "max"] as const
const OLLAMA_LEVELS = ["auto", "off", "low", "medium", "high", "max"] as const
const TOGGLE_LEVELS = ["auto", "off"] as const
const DEEPSEEK_LEVELS = ["auto", "off", "high", "max"] as const
const GLM_EFFORT_LEVELS = ["auto", "off", "low", "high", "max"] as const

/**
 * Builds the allowed thinking modes for a model. Its normalize step turns an unsupported mode into "auto"
 * and keeps a custom token budget inside the allowed range.
 */
function capabilities(
  modes: readonly ReasoningMode[],
  customBudgetRange: { min: number; max: number } = { min: 1, max: 32_768 },
): ReasoningCapabilities {
  return {
    modes,
    customBudgetRange,
    normalize(requested) {
      if (!modes.includes(requested.mode)) return { mode: "auto" }
      if (requested.mode !== "custom") return { mode: requested.mode }
      const budget = Math.min(customBudgetRange.max, Math.floor(requested.budgetTokens ?? 0))
      if (budget > 0 && budget < customBudgetRange.min) {
        return { mode: "custom", budgetTokens: customBudgetRange.min }
      }
      return budget > 0 ? { mode: "custom", budgetTokens: budget } : { mode: "auto" }
    },
  }
}

type ClaudeVersion = { family: string; major: number; minor: number }

/** `claude-sonnet-4-6` is 4.6; in `claude-sonnet-4-20250514` the date is not a minor version. */
function parseClaudeVersion(model: string): ClaudeVersion | null {
  const match = /claude-(?:(opus|sonnet|haiku)-(\d+)(?:[-_.](\d{1,2})(?!\d))?|(fable|mythos))(?:[-_.]|$)/i.exec(model)
  if (!match) return null
  if (match[4]) return { family: match[4].toLowerCase(), major: Number.POSITIVE_INFINITY, minor: 0 }
  return { family: match[1].toLowerCase(), major: Number(match[2]), minor: Number(match[3] ?? 0) }
}

/** Thinking is only `{type: "adaptive"}` plus effort: 4.6 and later, all 5.x, Fable and Mythos. */
function isClaude46OrLater(model: string): boolean {
  const v = parseClaudeVersion(model)
  return v !== null && (v.major >= 5 || (v.major === 4 && v.minor >= 6))
}

/** Rejects non-default temperature, top_p and top_k on every request: Opus 4.7 and later, all 5.x. */
function isClaudeWithoutSamplingParams(model: string): boolean {
  const v = parseClaudeVersion(model)
  return v !== null && (v.major >= 5 || (v.family === "opus" && v.major === 4 && v.minor >= 7))
}

/** True for Gemini 2.5 Pro model names, which cannot turn thinking off. */
function isGemini25Pro(model: string): boolean {
  return /gemini[-_.]?2\.5[-_.]?pro(?:[-_.]|$)/i.test(model)
}

/** True for Gemini 3 model names, which use thinking levels instead of a token budget. */
function isGemini3(model: string): boolean {
  return /gemini[-_.]?3(?:[-_.]|$)/i.test(model)
}

/** True for OpenAI thinking models (GPT-5 and later, and the o-series), and for Azure set to the GPT-5 family. */
function isOpenAiReasoningModel(config: LlmConfig): boolean {
  if (config.provider === "azure" && config.azureModelFamily === "gpt5") return true
  const model = config.model.trim().toLowerCase()
  return /^(?:gpt-(?:[5-9]|\d{2,})|o\d+)(?:[.\-_]|$)/.test(model)
}

/** True for GPT-6 and later model names, which are assumed to also allow "off" and "max". */
function isOpenAiFutureReasoningModel(config: LlmConfig): boolean {
  return /^gpt-(?:[6-9]|\d{2,})(?:[.\-_]|$)/.test(config.model.trim().toLowerCase())
}

/** True when the address is on openrouter.ai or one of its subdomains; false for an invalid URL. */
export function isOpenRouterEndpoint(endpoint: string): boolean {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase()
    return hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai")
  } catch {
    return false
  }
}

/** True when the address points to open.bigmodel.cn, the Zhipu GLM service. */
export function isBigModelEndpoint(endpoint: string): boolean {
  return /(?:^|\/\/)open\.bigmodel\.cn(?:[:/]|$)/i.test(endpoint)
}

export interface GlmVersion {
  major: number
  minor: number
}

/** "glm-4.7-flash" is 4.7 and "glm-5v-turbo" is 5.0; glm-z1-* and non-GLM ids give null. */
export function parseGlmVersion(model: string): GlmVersion | null {
  const match = /(?:^|[-_./])glm[-_.]?(\d+)(?:\.(\d+))?/i.exec(model.trim())
  if (!match) return null
  return { major: Number(match[1]), minor: match[2] ? Number(match[2]) : 0 }
}

/** True when the GLM version is the given major.minor version or newer. */
export function isGlmAtLeast(version: GlmVersion, major: number, minor: number): boolean {
  return version.major > major || (version.major === major && version.minor >= minor)
}

/**
 * Zhipu added `thinking.type` with GLM-4.5 and `reasoning_effort` (low, high,
 * max) with GLM-5.2; from GLM-5.3 thinking is always on and can only be
 * turned down. See docs.bigmodel.cn/cn/guide/capabilities/thinking.
 */
function glmReasoningModes(model: string): readonly ReasoningMode[] {
  const version = parseGlmVersion(model)
  if (!version || !isGlmAtLeast(version, 4, 5)) return AUTO_ONLY
  return isGlmAtLeast(version, 5, 2) ? GLM_EFFORT_LEVELS : TOGGLE_LEVELS
}

/**
 * Resolve only capabilities that are part of the selected wire contract.
 * Generic custom gateways deliberately stay Auto-only: a vendor-looking
 * model name does not prove that an aggregator accepts that vendor's private
 * request fields.
 */
export function resolveReasoningCapabilities(config: LlmConfig): ReasoningCapabilities {
  if (config.provider === "claude-code" || config.provider === "codex-cli") {
    return capabilities(AUTO_ONLY)
  }
  if (config.provider === "ollama") return capabilities(OLLAMA_LEVELS)
  if (config.provider === "google") {
    if (isGemini3(config.model)) return capabilities(THINKING_REQUIRED_LEVELS)
    if (isGemini25Pro(config.model)) {
      return capabilities(THINKING_REQUIRED_BUDGETS, { min: 128, max: 32_768 })
    }
    return capabilities(BUDGET_LEVELS)
  }
  if (config.provider === "anthropic") {
    return capabilities(
      isClaude46OrLater(config.model) ? THINKING_REQUIRED_LEVELS : BUDGET_LEVELS,
      { min: 1024, max: 32_768 },
    )
  }
  if (config.provider === "minimax") return capabilities(AUTO_ONLY)
  if (config.provider === "openai" || config.provider === "azure") {
    if (isOpenAiFutureReasoningModel(config)) return capabilities(OPENAI_FUTURE_LEVELS)
    return capabilities(isOpenAiReasoningModel(config) ? OPENAI_LEVELS : AUTO_ONLY)
  }
  if (config.provider === "custom") {
    const endpoint = config.customEndpoint.toLowerCase()
    if (isOpenRouterEndpoint(endpoint)) return capabilities(BUDGET_LEVELS)
    if (/api\.deepseek\.(?:com|cn)(?:[:/]|$)/.test(endpoint)) {
      return capabilities(DEEPSEEK_LEVELS)
    }
    if (/xiaomimimo\.com(?:[:/]|$)/.test(endpoint)) {
      return capabilities(TOGGLE_LEVELS)
    }
    if (isBigModelEndpoint(endpoint)) {
      return capabilities(glmReasoningModes(config.model))
    }
    // Anthropic-compatible custom endpoints are not necessarily Anthropic
    // itself (MiniMax, Kimi and enterprise proxies differ), so omission is the
    // only portable default. Users can select a first-party preset when they
    // need vendor-specific controls.
    return capabilities(AUTO_ONLY)
  }
  return capabilities(AUTO_ONLY)
}

/** Corrects a saved thinking setting so it is valid for the current provider and model. */
export function normalizeReasoningForProvider(
  config: LlmConfig,
  requested: ReasoningConfig,
): ReasoningConfig {
  return resolveReasoningCapabilities(config).normalize(requested)
}

/**
 * Reasoning for ingest's structured calls. Ingest hardcodes `{ mode: "off" }`
 * at every call site, which is the right default — thinking buys little on
 * structured extraction and a model that spends its budget on chain-of-thought
 * can return empty `content`, losing the page — but it is wrong as a *rule*:
 * some models reject disabling reasoning outright and answer 400, so every
 * ingest call fails with no way to fix it from the UI. Making it settable is
 * what lets those providers be used; "off" stays the default so existing
 * setups behave exactly as before.
 *
 * Keep this helper provider-agnostic. The provider layer normalizes the saved
 * value once when it builds the wire payload, including stale settings left by
 * a provider or model change.
 */
export function resolveIngestReasoning(config: LlmConfig): ReasoningConfig {
  return config.ingestReasoning ?? { mode: "off" }
}

/** True for Anthropic Claude 4.6 and later, which only accept adaptive thinking with an effort level. */
export function isAdaptiveAnthropicModel(config: LlmConfig): boolean {
  return config.provider === "anthropic" && isClaude46OrLater(config.model)
}

/** True for Anthropic models that refuse temperature, top_p and top_k, so the request must leave them out. */
export function rejectsAnthropicSamplingParams(config: LlmConfig): boolean {
  return config.provider === "anthropic" && isClaudeWithoutSamplingParams(config.model)
}

/** True for Google Gemini 3 models, which take a thinking level instead of a token budget. */
export function isGeminiThinkingLevelModel(config: LlmConfig): boolean {
  return config.provider === "google" && isGemini3(config.model)
}
