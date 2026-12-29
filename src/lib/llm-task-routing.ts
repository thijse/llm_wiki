/**
 * Chooses which model a task uses. The user sets up model roles (light, medium, heavy and vision), and
 * chat and ingest each use one role. A project can pick other roles, or its own older model choice.
 */
import { findLlmPreset } from "@/lib/llm-presets"
import { resolveConfig } from "@/lib/preset-resolver"
import type {
  LlmConfig,
  ProjectLlmOverride,
  CustomLlmPreset,
  ProviderConfigs,
  ReasoningConfig,
  TaskModelRoutingConfig,
} from "@/stores/wiki-store"
import { settings } from "@/ports"

export type LlmTaskKind = "chat" | "ingest"
export type ModelRole = "light" | "medium" | "heavy" | "vision"

const MODEL_ROLES: readonly ModelRole[] = ["light", "medium", "heavy", "vision"]

/**
 * The role a task uses, from the project's choice when it has one switched on, else from the shared setting.
 * Falls back to heavy for chat and light for ingest when the choice is not a known role.
 */
export function modelRoleForTask(
  task: LlmTaskKind,
  routing: TaskModelRoutingConfig,
  projectOverride?: ProjectLlmOverride,
): ModelRole {
  const selected = projectOverride?.enabled
    ? (task === "chat" ? projectOverride.chatRole : projectOverride.ingestRole)
    : (task === "chat" ? routing.chatRole : routing.ingestRole)
  return MODEL_ROLES.includes(selected as ModelRole)
    ? selected as ModelRole
    : task === "chat" ? "heavy" : "light"
}

/** The model setting for a role: its preset and model name when set, else the fallback setting. */
export function resolveModelRoleConfig(
  role: ModelRole,
  fallback: LlmConfig,
  providerConfigs: ProviderConfigs,
  routing: TaskModelRoutingConfig,
  customPresets: CustomLlmPreset[] = [],
): LlmConfig {
  const profile = routing.roleProfiles?.[role]
  let resolved = fallback
  if (profile?.presetId) {
    const preset = findLlmPreset(profile.presetId, customPresets)
    if (preset) {
      resolved = resolveConfig(preset, providerConfigs[profile.presetId], fallback)
    }
  }
  return profile?.model?.trim() ? { ...resolved, model: profile.model.trim() } : resolved
}

/** The model setting for chat in this project; uses the shared setting when the project has no working choice of its own. */
export function resolveProjectLlmConfig(
  globalConfig: LlmConfig,
  providerConfigs: ProviderConfigs,
  projectOverride: ProjectLlmOverride,
  customPresets: CustomLlmPreset[] = [],
  routing?: TaskModelRoutingConfig,
): LlmConfig {
  // A project selects which shared role its Chat work uses. The legacy
  // provider/model fields stay readable so earlier saved projects still work.
  if (projectOverride.enabled && routing && (projectOverride.chatRole || projectOverride.ingestRole)) {
    return resolveModelRoleConfig(
      modelRoleForTask("chat", routing, projectOverride),
      globalConfig,
      providerConfigs,
      routing,
      customPresets,
    )
  }
  if (!projectOverride.enabled || !projectOverride.presetId) return globalConfig
  const preset = findLlmPreset(projectOverride.presetId, customPresets)
  if (!preset) return globalConfig
  const baseOverride = providerConfigs[projectOverride.presetId]
  const override = projectOverride.model.trim()
    ? { ...baseOverride, model: projectOverride.model.trim() }
    : baseOverride
  return resolveConfig(preset, override, globalConfig)
}

/** The model setting without the key and custom headers, so it can be stored without secrets. */
export function projectLlmProfile(config: LlmConfig): Omit<LlmConfig, "apiKey" | "customHeaders"> {
  // Headers can contain gateway credentials, so keep them in the provider
  // credential record and merge them at runtime just like the API key.
  const { apiKey: _apiKey, customHeaders: _customHeaders, ...profile } = config
  return profile
}

/**
 * Resolve a task-specific provider from the current preset overrides.
 * Routing stores preset ids rather than credential snapshots so API-key,
 * endpoint, and model edits take effect immediately. Missing/deleted preset
 * ids fail safely to the active global configuration.
 */
export function resolveTaskLlmConfig(
  task: LlmTaskKind,
  fallback: LlmConfig,
  providerConfigs: ProviderConfigs,
  routing: TaskModelRoutingConfig,
  projectOverride?: ProjectLlmOverride,
  customPresets: CustomLlmPreset[] = [],
): LlmConfig {
  // Existing project-specific provider/model selections remain effective until
  // a user selects project roles. This prevents a settings upgrade changing a
  // project's model unexpectedly.
  if (projectOverride?.enabled && !projectOverride.chatRole && !projectOverride.ingestRole) {
    return fallback
  }
  const role = modelRoleForTask(task, routing, projectOverride)
  const hasRoleProfile = Boolean(routing.roleProfiles?.[role]?.presetId)
  if (!hasRoleProfile) {
    // Direct callers may still provide an unnormalized legacy routing object.
    // The store loader migrates this shape into role profiles before the app uses it.
    const legacyPresetId = task === "chat" ? routing.chatPresetId : routing.ingestPresetId
    if (legacyPresetId) {
      const preset = findLlmPreset(legacyPresetId, customPresets)
      if (preset) return resolveConfig(preset, providerConfigs[legacyPresetId], fallback)
    }
  }
  const resolved = resolveModelRoleConfig(role, fallback, providerConfigs, routing, customPresets)
  return withRoleReasoning(task, resolved, routing.roleProfiles?.[role]?.reasoning)
}

/**
 * A thinking level set on the role wins over the provider's own setting for that task.
 * "auto" on a role means "not set", so the provider's setting (for ingest: off by default) stays.
 */
function withRoleReasoning(
  task: LlmTaskKind,
  config: LlmConfig,
  roleReasoning: ReasoningConfig | undefined,
): LlmConfig {
  if (!roleReasoning || roleReasoning.mode === "auto") return config
  return task === "ingest"
    ? { ...config, ingestReasoning: roleReasoning, roleReasoningExplicit: true }
    : { ...config, reasoning: roleReasoning, roleReasoningExplicit: true }
}

/** Resolve against one atomic Zustand snapshot for imperative/background code. */
export function getTaskLlmConfig(task: LlmTaskKind, fallback?: LlmConfig): LlmConfig {
  const state = settings()
  return resolveTaskLlmConfig(
    task,
    fallback ?? state.llmConfig,
    state.providerConfigs,
    state.taskModelRouting,
    state.projectLlmOverride,
    state.customLlmPresets,
  )
}
