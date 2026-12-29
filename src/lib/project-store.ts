/**
 * Saves and loads the app's own settings in the `app-state.json` store: recent projects, model and
 * provider settings, search, proxy and API settings, and per-project choices such as output language
 * and folder watching.
 *
 * Many loaders clean up what they read, so an old or hand-edited value falls back to a safe default
 * instead of breaking the app. Some keys are also read by the Rust core, so their names must not change.
 */
import { loadStore } from "@/commands/host"
import type { WikiProject } from "@/types/wiki"
import type { ApiConfig, CustomLlmPreset, GeneralConfig, LlmConfig, ModelRole, SearchApiConfig, EmbeddingConfig, MineruConfig, MultimodalConfig, OutputLanguage, ProjectLlmOverride, ProviderConfigs, ProxyConfig, ScheduledImportConfig, SourceWatchConfig, TaskModelRoutingConfig } from "@/stores/wiki-store"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { normalizePath } from "@/lib/path-utils"
import { readRegistry, removeProjectInfo } from "@/lib/project-identity"
import { fileExists } from "@/commands/fs"
import { DEFAULT_ZOOM_LEVEL, clampZoomLevel } from "@/lib/zoom-level"
import { normalizeCommentMarkerRules } from "@/lib/comment-markers"

const STORE_NAME = "app-state.json"
const RECENT_PROJECTS_KEY = "recentProjects"
const LAST_PROJECT_KEY = "lastProject"

/** Opens the app settings store. */
async function getStore() {
  return loadStore(STORE_NAME)
}

/** Returns the recently opened projects, newest first, or an empty list. */
export async function getRecentProjects(): Promise<WikiProject[]> {
  const store = await getStore()
  const projects = await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)
  return projects ?? []
}

/** Returns the project that was open last, or null when there is none. */
export async function getLastProject(): Promise<WikiProject | null> {
  const store = await getStore()
  const project = await store.get<WikiProject>(LAST_PROJECT_KEY)
  return project ?? null
}

/** Remembers the project as the last one opened and moves it to the top of the recent list. */
export async function saveLastProject(project: WikiProject): Promise<void> {
  const store = await getStore()
  await store.set(LAST_PROJECT_KEY, project)
  await addToRecentProjects(project)
}

/** Puts the project at the top of the recent list, without duplicates, keeping at most 10 entries. */
export async function addToRecentProjects(
  project: WikiProject
): Promise<void> {
  const store = await getStore()
  const existing = (await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)) ?? []
  const filtered = existing.filter((p) => p.path !== project.path)
  const updated = [project, ...filtered].slice(0, 10)
  await store.set(RECENT_PROJECTS_KEY, updated)
}

const LLM_CONFIG_KEY = "llmConfig"
const PROVIDER_CONFIGS_KEY = "providerConfigs"
const ACTIVE_PRESET_KEY = "activePresetId"
const TASK_MODEL_ROUTING_KEY = "taskModelRouting"
const PROJECT_LLM_OVERRIDES_KEY = "projectLlmOverrides"
const CUSTOM_LLM_PRESETS_KEY = "customLlmPresets"
let projectLlmOverrideWrite = Promise.resolve()
let customLlmPresetWrite = Promise.resolve()

/** Saves the main AI model settings. */
export async function saveLlmConfig(config: LlmConfig): Promise<void> {
  const store = await getStore()
  await store.set(LLM_CONFIG_KEY, config)
}

/** Loads the main AI model settings, or null when none were saved. */
export async function loadLlmConfig(): Promise<LlmConfig | null> {
  const store = await getStore()
  return (await store.get<LlmConfig>(LLM_CONFIG_KEY)) ?? null
}

/** Saves the settings for each model provider. */
export async function saveProviderConfigs(configs: ProviderConfigs): Promise<void> {
  const store = await getStore()
  await store.set(PROVIDER_CONFIGS_KEY, configs)
}

/** Loads the settings for each model provider, or null when none were saved. */
export async function loadProviderConfigs(): Promise<ProviderConfigs | null> {
  const store = await getStore()
  return (await store.get<ProviderConfigs>(PROVIDER_CONFIGS_KEY)) ?? null
}

/** Saves the user's own model presets after cleaning them. Saves run one at a time so a newer list is never overwritten by an older one. */
export async function saveCustomLlmPresets(presets: CustomLlmPreset[]): Promise<void> {
  const normalized = normalizeCustomLlmPresets(presets)
  const write = customLlmPresetWrite.then(async () => {
    const store = await getStore()
    await store.set(CUSTOM_LLM_PRESETS_KEY, normalized)
  })
  customLlmPresetWrite = write.catch(() => { /* the caller gets this error from `await write`; the queue only waits */ })
  await write
}

/** Loads the user's own model presets, dropping invalid entries. */
export async function loadCustomLlmPresets(): Promise<CustomLlmPreset[]> {
  const store = await getStore()
  return normalizeCustomLlmPresets(await store.get<unknown>(CUSTOM_LLM_PRESETS_KEY))
}

/** Keeps at most 50 presets with a valid `custom-` id and a label, drops duplicates and shortens long labels. */
function normalizeCustomLlmPresets(value: unknown): CustomLlmPreset[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const normalized: CustomLlmPreset[] = []
  for (const entry of value) {
    if (normalized.length >= 50) break
    const candidate = entry as Partial<CustomLlmPreset> | null
    if (!candidate || typeof candidate !== "object") continue
    if (typeof candidate.id !== "string" || !/^custom-[A-Za-z0-9-]{1,80}$/.test(candidate.id)) continue
    const label = typeof candidate.label === "string" ? candidate.label.trim().slice(0, 80) : ""
    if (!label || seen.has(candidate.id)) continue
    seen.add(candidate.id)
    normalized.push({ id: candidate.id, label })
  }
  return normalized
}

/** Saves which model preset is selected, or null for none. */
export async function saveActivePresetId(id: string | null): Promise<void> {
  const store = await getStore()
  await store.set(ACTIVE_PRESET_KEY, id)
}

/** Loads which model preset is selected, or null for none. */
export async function loadActivePresetId(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string | null>(ACTIVE_PRESET_KEY)) ?? null
}

/** Returns the value when it is a known model role (light, medium, heavy or vision), otherwise the fallback. */
export function normalizeModelRole(value: unknown, fallback: ModelRole): ModelRole {
  return value === "light" || value === "medium" || value === "heavy" || value === "vision"
    ? value
    : fallback
}

/**
 * Cleans saved settings for which model role handles chat and ingest. Older settings that named a
 * preset per task are turned into role profiles. Returns null when nothing usable was saved.
 */
export function normalizeTaskModelRouting(value: unknown): TaskModelRoutingConfig | null {
  if (!value || typeof value !== "object") return null
  const saved = value as Partial<TaskModelRoutingConfig>
  const legacyChatPresetId = typeof saved.chatPresetId === "string" && saved.chatPresetId.trim()
    ? saved.chatPresetId.trim()
    : null
  const legacyIngestPresetId = typeof saved.ingestPresetId === "string" && saved.ingestPresetId.trim()
    ? saved.ingestPresetId.trim()
    : null
  const roleProfiles: TaskModelRoutingConfig["roleProfiles"] = {}
  if (saved.roleProfiles && typeof saved.roleProfiles === "object") {
    for (const role of ["light", "medium", "heavy", "vision"] as const) {
      const prof = saved.roleProfiles[role]
      if (!prof || typeof prof !== "object") continue
      roleProfiles[role] = {
        presetId: typeof prof.presetId === "string" && prof.presetId.trim() ? prof.presetId.trim() : null,
        ...(typeof prof.model === "string" && prof.model.trim() ? { model: prof.model.trim() } : {}),
        ...(prof.reasoning && typeof prof.reasoning === "object" && typeof prof.reasoning.mode === "string"
          ? { reasoning: prof.reasoning }
          : {}),
      }
    }
  }
  // Saved provider routes become roles without changing the provider/model they use.
  if (legacyIngestPresetId && !roleProfiles.light?.presetId) {
    roleProfiles.light = { ...roleProfiles.light, presetId: legacyIngestPresetId }
  }
  if (legacyChatPresetId && !roleProfiles.heavy?.presetId) {
    roleProfiles.heavy = { ...roleProfiles.heavy, presetId: legacyChatPresetId }
  }
  return {
    chatPresetId: legacyChatPresetId,
    ingestPresetId: legacyIngestPresetId,
    chatRole: normalizeModelRole(saved.chatRole, "heavy"),
    ingestRole: normalizeModelRole(saved.ingestRole, "light"),
    ...(Object.keys(roleProfiles).length > 0 ? { roleProfiles } : {}),
  }
}

/** Saves the cleaned model routing for chat and ingest; does nothing when the input is not usable. */
export async function saveTaskModelRouting(config: TaskModelRoutingConfig): Promise<void> {
  const normalized = normalizeTaskModelRouting(config)
  if (!normalized) return
  const store = await getStore()
  await store.set(TASK_MODEL_ROUTING_KEY, normalized)
}

/** Loads the model routing for chat and ingest, or null when none was saved. */
export async function loadTaskModelRouting(): Promise<TaskModelRoutingConfig | null> {
  const store = await getStore()
  return normalizeTaskModelRouting(await store.get<unknown>(TASK_MODEL_ROUTING_KEY))
}

/** Saves a project's own model choice, which replaces the app-wide model when enabled. */
export async function saveProjectLlmOverride(
  projectId: string,
  config: ProjectLlmOverride,
): Promise<void> {
  // Store updates are read-modify-write. Serialize them so rapid model input
  // or concurrent project edits cannot let an older write overwrite a newer
  // snapshot (or drop another project's entry).
  const write = projectLlmOverrideWrite.then(async () => {
    const store = await getStore()
    const existing = (await store.get<Record<string, ProjectLlmOverride>>(PROJECT_LLM_OVERRIDES_KEY)) ?? {}
    await store.set(PROJECT_LLM_OVERRIDES_KEY, { ...existing, [projectId]: config })
  })
  projectLlmOverrideWrite = write.catch(() => { /* the caller gets this error from `await write`; the queue only waits */ })
  await write
}

/** Loads a project's own model choice; when nothing was saved it returns a disabled override. */
export async function loadProjectLlmOverride(projectId: string): Promise<ProjectLlmOverride> {
  const store = await getStore()
  const existing = await store.get<Record<string, Partial<ProjectLlmOverride>>>(PROJECT_LLM_OVERRIDES_KEY)
  const saved = existing?.[projectId]
  return {
    enabled: saved?.enabled === true,
    presetId: typeof saved?.presetId === "string" ? saved.presetId : null,
    model: typeof saved?.model === "string" ? saved.model : "",
    ...(saved?.chatRole ? { chatRole: normalizeModelRole(saved.chatRole, "heavy") } : {}),
    ...(saved?.ingestRole ? { ingestRole: normalizeModelRole(saved.ingestRole, "light") } : {}),
    profile: saved?.profile,
  }
}

const SEARCH_API_KEY = "searchApiConfig"

/** Saves the web search provider settings. */
export async function saveSearchApiConfig(config: SearchApiConfig): Promise<void> {
  const store = await getStore()
  await store.set(SEARCH_API_KEY, config)
}

/** Loads the web search provider settings, or null when none were saved. */
export async function loadSearchApiConfig(): Promise<SearchApiConfig | null> {
  const store = await getStore()
  return (await store.get<SearchApiConfig>(SEARCH_API_KEY)) ?? null
}

const EMBEDDING_KEY = "embeddingConfig"

/** Saves the embedding settings (the model that turns text into vectors for meaning-based search). */
export async function saveEmbeddingConfig(config: EmbeddingConfig): Promise<void> {
  const store = await getStore()
  await store.set(EMBEDDING_KEY, config)
}

/** Loads the embedding settings, or null when none were saved. */
export async function loadEmbeddingConfig(): Promise<EmbeddingConfig | null> {
  const store = await getStore()
  return (await store.get<EmbeddingConfig>(EMBEDDING_KEY)) ?? null
}

const MULTIMODAL_KEY = "multimodalConfig"

/** Saves the settings for the model that reads images. */
export async function saveMultimodalConfig(config: MultimodalConfig): Promise<void> {
  const store = await getStore()
  await store.set(MULTIMODAL_KEY, config)
}

/** Loads the settings for the model that reads images, or null when none were saved. */
export async function loadMultimodalConfig(): Promise<MultimodalConfig | null> {
  const store = await getStore()
  return (await store.get<MultimodalConfig>(MULTIMODAL_KEY)) ?? null
}

const MINERU_KEY = "mineruConfig"
const DEFAULT_LOCAL_MINERU_ENDPOINT = "http://127.0.0.1:8000"
const LOCAL_MINERU_BACKENDS = new Set([
  "pipeline",
  "vlm-engine",
  "hybrid-engine",
  "vlm-http-client",
  "hybrid-http-client",
])

/** Fills in defaults and drops unknown values in the MinerU settings (the PDF-to-Markdown converter, in the cloud or local). */
function normalizeMineruConfig(config: MineruConfig): MineruConfig {
  return {
    enabled: config.enabled === true,
    backend: config.backend === "local" ? "local" : "cloud",
    localEndpoint:
      typeof config.localEndpoint === "string" && config.localEndpoint.trim()
        ? config.localEndpoint.trim()
        : DEFAULT_LOCAL_MINERU_ENDPOINT,
    localToken: typeof config.localToken === "string" ? config.localToken.trim() : "",
    localBackend: LOCAL_MINERU_BACKENDS.has(config.localBackend ?? "")
      ? config.localBackend
      : "hybrid-engine",
    localEffort: config.localEffort === "high" ? "high" : "medium",
    localParseMethod:
      config.localParseMethod === "txt" || config.localParseMethod === "ocr"
        ? config.localParseMethod
        : "auto",
    localLanguage:
      typeof config.localLanguage === "string" && config.localLanguage.trim()
        ? config.localLanguage.trim()
        : "ch",
    localFormulaEnabled: config.localFormulaEnabled !== false,
    localTableEnabled: config.localTableEnabled !== false,
    localImageAnalysis: config.localImageAnalysis !== false,
    localServerUrl:
      typeof config.localServerUrl === "string" ? config.localServerUrl.trim() : "",
    token: typeof config.token === "string" ? config.token : "",
    modelVersion: config.modelVersion === "pipeline" ? "pipeline" : "vlm",
  }
}

/** Keeps a zoom level within the allowed range, or returns the default when it is not a number. */
function normalizeZoomLevel(level: unknown): number {
  return typeof level === "number" && Number.isFinite(level)
    ? clampZoomLevel(level)
    : DEFAULT_ZOOM_LEVEL
}

export const __projectStoreTest = {
  normalizeMineruConfig,
  normalizeZoomLevel,
  normalizeCustomLlmPresets,
  normalizeTaskModelRouting,
}

/** Saves the cleaned MinerU settings. */
export async function saveMineruConfig(config: MineruConfig): Promise<void> {
  const store = await getStore()
  await store.set(MINERU_KEY, normalizeMineruConfig(config))
}

/** Loads the cleaned MinerU settings, or null when none were saved. */
export async function loadMineruConfig(): Promise<MineruConfig | null> {
  const store = await getStore()
  const config = await store.get<MineruConfig>(MINERU_KEY)
  return config ? normalizeMineruConfig(config) : null
}

// IMPORTANT: Keep this key in sync with the Rust setup hook
// (src-tauri/src/proxy.rs), which reads this exact field name from
// the same `app-state.json` store at app launch to translate the
// config into HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars.
const PROXY_CONFIG_KEY = "proxyConfig"

/** Saves the network proxy settings and writes them to disk at once. */
export async function saveProxyConfig(config: ProxyConfig): Promise<void> {
  const store = await getStore()
  await store.set(PROXY_CONFIG_KEY, config)
  // Force-flush to disk. The store is opened with `autoSave: true`,
  // which is a 100ms debounce — not an immediate write. For most
  // settings that's fine, but the proxy config is on the startup
  // critical path: the Rust setup hook reads `app-state.json` on
  // launch to apply HTTP_PROXY / HTTPS_PROXY / NO_PROXY. If the
  // user saves and quits within the debounce window the disk
  // value would lag behind in-memory, and the next launch would
  // boot with the wrong proxy.
  await store.save()
}

/** Loads the network proxy settings, or null when none were saved. */
export async function loadProxyConfig(): Promise<ProxyConfig | null> {
  const store = await getStore()
  return (await store.get<ProxyConfig>(PROXY_CONFIG_KEY)) ?? null
}

// Local API server config. KEY MUST stay `apiConfig` — the Rust
// `api_server` module reads `parsed.get("apiConfig")` from this same
// `app-state.json` on every request (5s cache). Rename one side and
// the API silently goes back to "no token configured = 401 forever".
const API_CONFIG_KEY = "apiConfig"

/** Saves the local HTTP API settings, including its token, and writes them to disk at once. */
export async function saveApiConfig(config: ApiConfig): Promise<void> {
  const store = await getStore()
  await store.set(API_CONFIG_KEY, config)
  // Force-flush. The 100ms debounce default is fine for cosmetic
  // settings, but the API token is on a security hot path — a user
  // generates one, hits Save, then immediately curls the API from
  // another terminal. We want the disk file to match in-memory
  // state before the next request reads it.
  await store.save()
}

/** Loads the local HTTP API settings, or null when none were saved. */
export async function loadApiConfig(): Promise<ApiConfig | null> {
  const store = await getStore()
  return (await store.get<ApiConfig>(API_CONFIG_KEY)) ?? null
}

const GENERAL_CONFIG_KEY = "generalConfig"

export const DEFAULT_GENERAL_CONFIG: GeneralConfig = {
  autostart: false,
  startMinimized: false,
  closeBehavior: "minimize",
  commentMarkerRules: [],
}

/** Returns complete general settings (start-up, close button, comment markers), using defaults for missing or invalid values. */
export function normalizeGeneralConfig(config?: Partial<GeneralConfig> | null): GeneralConfig {
  const closeBehavior = config?.closeBehavior
  return {
    autostart: typeof config?.autostart === "boolean" ? config.autostart : DEFAULT_GENERAL_CONFIG.autostart,
    startMinimized:
      typeof config?.startMinimized === "boolean"
        ? config.startMinimized
        : DEFAULT_GENERAL_CONFIG.startMinimized,
    closeBehavior:
      closeBehavior === "ask" || closeBehavior === "minimize" || closeBehavior === "exit"
        ? closeBehavior
        : DEFAULT_GENERAL_CONFIG.closeBehavior,
    commentMarkerRules: normalizeCommentMarkerRules(config?.commentMarkerRules),
  }
}

/** Saves the cleaned general settings and writes them to disk at once. */
export async function saveGeneralConfig(config: GeneralConfig): Promise<void> {
  const store = await getStore()
  await store.set(GENERAL_CONFIG_KEY, normalizeGeneralConfig(config))
  await store.save()
}

/** Loads the general settings, with defaults for anything missing. */
export async function loadGeneralConfig(): Promise<GeneralConfig> {
  const store = await getStore()
  const config = await store.get<Partial<GeneralConfig>>(GENERAL_CONFIG_KEY)
  return normalizeGeneralConfig(config)
}

const SCHEDULED_IMPORT_KEY_PREFIX = "scheduledImportConfig:"

/** Builds the store key for one project's scheduled import settings, based on its folder path. */
function scheduledImportKey(projectPath: string): string {
  return `${SCHEDULED_IMPORT_KEY_PREFIX}${normalizePath(projectPath)}`
}

const SCHEDULED_IMPORT_GLOBAL_KEY = "scheduledImportConfig"

/** Saves a project's scheduled import settings and writes them to disk at once. */
export async function saveScheduledImportConfig(projectPath: string, config: ScheduledImportConfig): Promise<void> {
  const store = await getStore()
  await store.set(scheduledImportKey(projectPath), config)
  await store.save()
}

/** Loads a project's scheduled import settings. Old app-wide settings are moved to this project the first time. */
export async function loadScheduledImportConfig(projectPath: string): Promise<ScheduledImportConfig | null> {
  const store = await getStore()
  const perProject = await store.get<ScheduledImportConfig>(scheduledImportKey(projectPath))
  if (perProject) return perProject
  // Migrate from legacy global key (pre-0.4.8)
  const legacy = await store.get<ScheduledImportConfig>(SCHEDULED_IMPORT_GLOBAL_KEY)
  if (legacy) {
    await store.set(scheduledImportKey(projectPath), legacy)
    await store.delete(SCHEDULED_IMPORT_GLOBAL_KEY)
    await store.save()
    return legacy
  }
  return null
}

/** Removes a project from the recent list, and also clears it as the last project so it is not opened again at start-up. */
export async function removeFromRecentProjects(
  path: string
): Promise<void> {
  const store = await getStore()
  const existing = (await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)) ?? []
  const updated = existing.filter((p) => p.path !== path)
  await store.set(RECENT_PROJECTS_KEY, updated)
  // ALSO clear the last-project pointer if it points at the project
  // we just removed. Without this, App.tsx's startup auto-open
  // (`getLastProject()` → `openProject()` → `saveLastProject()`)
  // re-adds the removed entry back to recents on the next launch,
  // making the delete look like it didn't take. Reported by user
  // as "deleted project comes back after restart."
  const last = await store.get<WikiProject>(LAST_PROJECT_KEY)
  if (last && last.path === path) {
    await store.delete(LAST_PROJECT_KEY)
  }
}

/**
 * Paths of the given projects whose folder was not found. A failed check
 * counts as present. An unmounted drive also reads as missing, so callers
 * only mark it and leave cleanup to the user.
 */
export async function findMissingProjectPaths(projects: WikiProject[]): Promise<Set<string>> {
  const missing = await Promise.all(
    projects.map((p) => fileExists(p.path).then((exists) => !exists, () => false)),
  )
  return new Set(projects.filter((_, i) => missing[i]).map((p) => p.path))
}

/** Removes one project's entry from a setting that is stored per project id. */
async function deleteProjectEntry(key: string, projectId: string): Promise<void> {
  const store = await getStore()
  const entries = await store.get<Record<string, unknown>>(key)
  if (!entries || !(projectId in entries)) return
  const { [projectId]: _removed, ...rest } = entries
  await store.set(key, rest)
}

/**
 * Remove a project whose folder is gone from the recent list, the registry
 * and its saved settings. Nothing on disk is touched. If the folder exists
 * again, or a project with the same id lives elsewhere, the id-keyed settings
 * stay. The recent entry is removed last, so a failed call can be retried.
 */
export async function forgetProject(project: WikiProject): Promise<void> {
  // A drive that mounted after the welcome screen loaded brings the folder back.
  if (!(await findMissingProjectPaths([project])).has(project.path)) {
    await removeFromRecentProjects(project.path)
    return
  }
  // The id lives inside the project folder, so a moved or copied folder keeps it.
  let clearIdSettings = false
  if (project.id) {
    const registered = (await readRegistry())[project.id]
    const movedAway = registered !== undefined && registered.path !== normalizePath(project.path)
    const copies = (await getRecentProjects()).filter(
      (p) => p.id === project.id && p.path !== project.path,
    )
    const liveCopy = (await findMissingProjectPaths(copies)).size < copies.length
    clearIdSettings = !movedAway && !liveCopy
  }
  const store = await getStore()
  await store.delete(scheduledImportKey(project.path))
  if (clearIdSettings) {
    await deleteProjectEntry(PROJECT_OUTPUT_LANGUAGE_KEY, project.id)
    await deleteProjectEntry(PROJECT_FILE_SYNC_KEY, project.id)
    await deleteProjectEntry(SOURCE_WATCH_CONFIG_KEY, project.id)
    await removeProjectInfo(project.id)
    // Same queue as saveProjectLlmOverride, so a pending save cannot write the entry back.
    const write = projectLlmOverrideWrite.then(() =>
      deleteProjectEntry(PROJECT_LLM_OVERRIDES_KEY, project.id),
    )
    projectLlmOverrideWrite = write.catch(() => { /* the caller gets this error from `await write`; the queue only waits */ })
    await write
  }
  await removeFromRecentProjects(project.path)
}

const LANGUAGE_KEY = "language"

/** Saves the language of the app's screens. */
export async function saveLanguage(lang: string): Promise<void> {
  const store = await getStore()
  await store.set(LANGUAGE_KEY, lang)
}

/** Loads the language of the app's screens, or null when none was chosen. */
export async function loadLanguage(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string>(LANGUAGE_KEY)) ?? null
}

const THEME_KEY = "theme"

/** Saves the colour theme. */
export async function saveTheme(theme: "light" | "dark" | "system"): Promise<void> {
  const store = await getStore()
  await store.set(THEME_KEY, theme)
}

/** Loads the colour theme, or null when none was chosen. */
export async function loadTheme(): Promise<"light" | "dark" | "system" | null> {
  const store = await getStore()
  return (await store.get<"light" | "dark" | "system">(THEME_KEY)) ?? null
}

const OUTPUT_LANGUAGE_KEY = "outputLanguage"
const PROJECT_OUTPUT_LANGUAGE_KEY = "projectOutputLanguages"
const PROJECT_FILE_SYNC_KEY = "projectFileSyncEnabled"
const SOURCE_WATCH_CONFIG_KEY = "sourceWatchConfig"
const SOURCE_WATCH_ALL_PROJECTS_KEY = "sourceWatchAllProjects"

/** Saves the language for generated wiki text, for the given project when an id is passed, and always as the app-wide value. */
export async function saveOutputLanguage(lang: OutputLanguage, projectId?: string): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, OutputLanguage>>(PROJECT_OUTPUT_LANGUAGE_KEY)) ?? {}
    await store.set(PROJECT_OUTPUT_LANGUAGE_KEY, { ...existing, [projectId]: lang })
  }
  await store.set(OUTPUT_LANGUAGE_KEY, lang)
}

/** Loads the language for generated wiki text: the project's own value when an id is passed, otherwise the app-wide one. */
export async function loadOutputLanguage(projectId?: string): Promise<OutputLanguage | null> {
  const store = await getStore()
  if (projectId) {
    const projectLanguages = await store.get<Record<string, OutputLanguage>>(PROJECT_OUTPUT_LANGUAGE_KEY)
    return projectLanguages?.[projectId] ?? null
  }
  return (await store.get<OutputLanguage>(OUTPUT_LANGUAGE_KEY)) ?? null
}

/** Saves whether file syncing is on, for one project or, without an id, as the default. */
export async function saveProjectFileSyncEnabled(enabled: boolean, projectId?: string): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)) ?? {}
    await store.set(PROJECT_FILE_SYNC_KEY, { ...existing, [projectId]: enabled })
    return
  }
  const existing = (await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)) ?? {}
  await store.set(PROJECT_FILE_SYNC_KEY, { ...existing, default: enabled })
}

/** Loads whether file syncing is on: the project's value, then the default, and true when neither was saved. */
export async function loadProjectFileSyncEnabled(projectId?: string): Promise<boolean> {
  const store = await getStore()
  const settings = await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)
  if (projectId && settings && typeof settings[projectId] === "boolean") {
    return settings[projectId]
  }
  if (settings && typeof settings.default === "boolean") {
    return settings.default
  }
  return true
}

/** Saves the source folder watch settings for one project or, without an id, as the default. */
export async function saveSourceWatchConfig(config: SourceWatchConfig, projectId?: string): Promise<void> {
  const store = await getStore()
  const normalized = normalizeSourceWatchConfig(config)
  const existing = (await store.get<Record<string, SourceWatchConfig>>(SOURCE_WATCH_CONFIG_KEY)) ?? {}
  await store.set(SOURCE_WATCH_CONFIG_KEY, {
    ...existing,
    [projectId ?? "default"]: normalized,
  })
  await store.save()
}

/** Loads the source folder watch settings: the project's, then the default, then built from the older file-sync switch. */
export async function loadSourceWatchConfig(projectId?: string): Promise<SourceWatchConfig> {
  const store = await getStore()
  const settings = await store.get<Record<string, SourceWatchConfig>>(SOURCE_WATCH_CONFIG_KEY)
  const config = projectId ? settings?.[projectId] : undefined
  if (config) return normalizeSourceWatchConfig(config)
  if (settings?.default) return normalizeSourceWatchConfig(settings.default)

  const legacyEnabled = await loadProjectFileSyncEnabled(projectId)
  return normalizeSourceWatchConfig({ enabled: legacyEnabled })
}

/** Saves whether source folders are watched for all projects, not only the open one. */
export async function saveSourceWatchAllProjects(enabled: boolean): Promise<void> {
  const store = await getStore()
  await store.set(SOURCE_WATCH_ALL_PROJECTS_KEY, enabled)
  await store.save()
}

/** Loads whether source folders are watched for all projects; false unless it was turned on. */
export async function loadSourceWatchAllProjects(): Promise<boolean> {
  const store = await getStore()
  return (await store.get<boolean>(SOURCE_WATCH_ALL_PROJECTS_KEY)) === true
}

// ── Update-check persistence ──────────────────────────────────────────────
// Small slice of state the UI-layer update store hydrates from on boot.
// Only fields that should persist across launches: the user's "enable
// auto-check" toggle, the timestamp we last checked (so the 6-hour cache
// survives restarts), and the version the user explicitly dismissed
// (so we don't re-nag on every restart until a newer version is out).

const UPDATE_CHECK_STATE_KEY = "updateCheckState"

export interface PersistedUpdateCheckState {
  enabled: boolean
  lastCheckedAt: number | null
  dismissedVersion: string | null
}

/** Saves the update check settings and history. */
export async function saveUpdateCheckState(
  state: PersistedUpdateCheckState,
): Promise<void> {
  const store = await getStore()
  await store.set(UPDATE_CHECK_STATE_KEY, state)
}

/** Loads the update check settings and history, or null when none were saved. */
export async function loadUpdateCheckState(): Promise<PersistedUpdateCheckState | null> {
  const store = await getStore()
  return (
    (await store.get<PersistedUpdateCheckState>(UPDATE_CHECK_STATE_KEY)) ?? null
  )
}

const ZOOM_LEVEL_KEY = "zoomLevel"

/** Saves the window zoom level, kept within the allowed range. */
export async function saveZoomLevel(level: number): Promise<void> {
  const store = await getStore()
  await store.set(ZOOM_LEVEL_KEY, normalizeZoomLevel(level))
  await store.save()
}

/** Loads the window zoom level, or the default when none was saved. */
export async function loadZoomLevel(): Promise<number> {
  const store = await getStore()
  const level = await store.get<number>(ZOOM_LEVEL_KEY)
  return normalizeZoomLevel(level)
}
