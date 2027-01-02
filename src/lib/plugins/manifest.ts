/**
 * Types and checks for a plugin's `plugin.json` file (its manifest) and for the settings it declares.
 * Every value read from a manifest is checked here, so the rest of the app can trust the result.
 *
 * The file also holds the built-in settings presets that a plugin can include by name, the merge of
 * those presets with the plugin's own settings, the checks of saved settings against the settings
 * description, and the filling-in of prompt templates.
 */
import { isRecord } from "@/rpc/params"

export type PluginKind = "librarian" | "importer" | "tool"
export type PluginRuntimeKind = "node" | "process" | "python" | "uv"
export type PluginFieldType = "string" | "number" | "integer" | "boolean" | "array"
export type PluginFieldFormat =
  | "secret"
  | "path"
  | "folder-list"
  | "prompt"
  | "project"
  | "schedule"
  | "model-role"

export interface PluginFolderListEntry {
  path: string
  includeSubdirs: boolean
}

export interface PluginRuntimeSpec {
  kind: PluginRuntimeKind
  /** Entry script relative to package root when `kind === "node"`, e.g. `"worker.mjs"`. */
  entry?: string
  /** Executable name or relative path when `kind !== "node"`, e.g. `"python"`. */
  executable?: string
  /** Arguments passed directly to the process (never through a shell). */
  args: string[]
  /** Working directory relative to the package root; defaults to `"."`. */
  workingDirectory: string
  /** Optional Node version range, e.g. `">=22.0.0"`. */
  nodeVersion?: string
}

export interface PluginCommandSpec {
  id: string
  title: string
  description?: string
  supportsCancel: boolean
  preview: boolean
  /** Safe to start again after a crash: the plugin saves its progress and continues from it. */
  resumable: boolean
}

export interface PluginPromptSpec {
  id: string
  title: string
  file: string
  role: "light" | "medium" | "heavy" | "vision"
  description?: string
}

export interface PluginConfigProperty {
  type: PluginFieldType
  title?: string
  description?: string
  /** Detailed plain-English explanation shown on hover, including default behavior. */
  help?: string
  default?: unknown
  enum?: string[]
  minimum?: number
  maximum?: number
  format?: PluginFieldFormat
}

export interface PluginConfigSchema {
  type: "object"
  properties: Record<string, PluginConfigProperty>
  required: string[]
}

export interface PluginUiGroup {
  title: string
  fields: string[]
}

export interface PluginUiSchema {
  groups: PluginUiGroup[]
}

export type ActivityCategoryTag =
  | "connector"
  | "content-generation"
  | "librarian"
  | "maintenance"

export type WikiDomainEventType =
  | "app.startup"
  | "source.accepted"
  | "ingest.completed"
  | "pages.changed"
  | "pages.searchable"
  | "review.resolved"
  | "timer.fired"
  | "calendar.fired"
  | "activity.completed"

export interface PluginSubscriptionSpec {
  id: string
  events: WikiDomainEventType[]
  command: string
  pathPrefixes: string[]
  ignoreAuthors: string[]
  afterActivities?: string[]
  minCumulativeCount?: number
  debounceMs: number
  minIntervalMs: number
  everySeconds?: number
  useDecisionStep: boolean
  enabledByDefault: boolean
}

export interface PluginPanelSpec {
  id: string
  title: string
  entry: string
}

export type PluginManagedFileScope = "project" | "plugin"

export interface PluginManagedFileSpec {
  id: string
  title: string
  /**
   * Safe relative `.json` path:
   * - `scope: "project"` (default): inside `.llm-wiki/` of the active wiki project (for example `".llm-wiki/people-rules.json"`).
   * - `scope: "plugin"`: inside the plugin's own app-data folder (`plugins/files/<plugin-id>/`).
   */
  path: string
  scope: PluginManagedFileScope
  description?: string
  help?: string
  defaultHeader: string[]
  defaultContent: unknown
  /**
   * Set when this file holds suggestions for another managed file of the same plugin, such as suggested rules.
   * The Review page then shows them; accepting one appends it to `list` in the file `file`.
   */
  suggestsFor?: PluginManagedFileSuggestionTarget
}

/** Where accepted suggestions go: the id of another managed file and the name of its list. */
export interface PluginManagedFileSuggestionTarget {
  file: string
  list: string
  /**
   * A command that applies the target file's rules to items imported earlier. The Review page first runs it as
   * a preview (dry run) to show what would change, then for real after the user confirms.
   */
  applyCommand?: string
}

export type PluginSettingsPresetId =
  | "connector-common"
  | "cursor-window"
  | "folder-source"
  | "full-sync-safety"
  | "ai-triage"

export interface PluginManifest {
  manifestVersion: 1
  id: string
  name: string
  version: string
  description?: string
  protocolVersion: 1
  kinds: PluginKind[]
  tags?: ActivityCategoryTag[]
  enabledByDefault?: boolean
  runtime: PluginRuntimeSpec
  commands: PluginCommandSpec[]
  capabilities: string[]
  resources: string[]
  healthCheck: boolean
  configuration?: {
    presets?: PluginSettingsPresetId[]
    schema?: string
    uiSchema?: string
    defaults: Record<string, unknown>
  }
  prompts: PluginPromptSpec[]
  subscriptions?: PluginSubscriptionSpec[]
  panels?: PluginPanelSpec[]
  managedFiles?: PluginManagedFileSpec[]
  schemaAddendum?: string
}

export interface InstalledPluginSummary {
  manifest: PluginManifest
  enabled: boolean
  /** Normalized project paths where this plugin is disabled for that project only. */
  disabledProjects?: string[]
  bundled?: boolean
  installedAt: string
  packageDir: string
  configSchema: PluginConfigSchema | null
  uiSchema: PluginUiSchema | null
  defaultPrompts: Record<string, string>
  promptWarnings: string[]
}

/** Tells whether a plugin is switched on and not turned off for this project; folder paths are compared loosely. */
export function isPluginEnabledForProject(
  plugin: Pick<InstalledPluginSummary, "enabled" | "disabledProjects">,
  projectPath?: string,
): boolean {
  if (!plugin.enabled) return false
  if (!projectPath || !plugin.disabledProjects || plugin.disabledProjects.length === 0) {
    return true
  }
  const target = projectPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return !plugin.disabledProjects.some(
    (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === target,
  )
}

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ALLOWED_KINDS: readonly PluginKind[] = ["librarian", "importer", "tool"]
const ALLOWED_RUNTIMES: readonly PluginRuntimeKind[] = ["node", "process", "python", "uv"]
const ALLOWED_FIELD_TYPES: readonly PluginFieldType[] = ["string", "number", "integer", "boolean", "array"]
const ALLOWED_FORMATS: readonly PluginFieldFormat[] = [
  "secret",
  "path",
  "folder-list",
  "prompt",
  "project",
  "schedule",
  "model-role",
]

const ALLOWED_SETTINGS_PRESETS: readonly PluginSettingsPresetId[] = [
  "connector-common",
  "cursor-window",
  "folder-source",
  "full-sync-safety",
  "ai-triage",
]

const PRESET_DEFINITIONS: Record<
  PluginSettingsPresetId,
  { groupTitle: string; properties: Record<string, PluginConfigProperty> }
> = {
  "folder-source": {
    groupTitle: "Source",
    properties: {
      sourceFolder: {
        type: "string",
        format: "path",
        title: "Source folder",
        description: "Local folder to read files from.",
        help: "Pick the folder on your computer that holds the files you want to import. If you leave this empty, the connector cannot scan any files and will ask you to choose a folder first. Imported copies are saved into your wiki's raw/sources folder.",
        default: "",
      },
    },
  },
  "cursor-window": {
    groupTitle: "Sync window",
    properties: {
      lookbackDays: {
        type: "integer",
        title: "First-sync lookback (days)",
        description: "How far back to read only when this connector has no saved checkpoint yet.",
        help: "Sets the earliest date for the first successful sync, or after you deliberately clear this connector's saved state. For example, enter 365 to import about one year of mail. Later syncs use the saved checkpoint and read only newer items, with a small overlap to keep conversations together. Changing this value does not re-import older items after the first successful sync.",
        default: 30,
        minimum: 1,
        maximum: 3650,
      },
    },
  },
  "ai-triage": {
    groupTitle: "AI filtering",
    properties: {
      useAiTriage: {
        type: "boolean",
        title: "Filter items with AI",
        description: "Use a configured language model to skip noise items before importing.",
        help: "When turned on, the plugin asks a fast AI model to skip automated alerts or unimportant chatter before saving them into your wiki. By default this is off, so every item matching your folder and word filters is imported.",
        default: false,
      },
      modelRole: {
        type: "string",
        format: "model-role",
        title: "AI model role",
        description: "Which model tier to use when AI filtering is turned on.",
        help: "Chooses which configured AI model tier runs the filter. Light is fast and cheap for high volume (default). Heavy is slower and better for tricky decisions. Vision is for reading images.",
        default: "light",
      },
    },
  },
  "full-sync-safety": {
    groupTitle: "Privacy and safety",
    properties: {
      confirmLargeDelete: {
        type: "boolean",
        title: "Confirm bulk deletions",
        description: "Allow removing sources when more than 10% of previously imported items disappear at once.",
        help: "Safety guard for folder syncs. By default (off), if more than 10% of previously imported files vanish at once (for example because a drive was unplugged), the app holds back the deletions instead of removing them. Turn this on only when you intentionally deleted a large batch of files.",
        default: false,
      },
    },
  },
  "connector-common": {
    groupTitle: "Privacy and safety",
    properties: {
      dataClass: {
        type: "string",
        title: "Data classification",
        description: "Sensitivity label attached to imported sources for model routing rules.",
        help: "Labels how sensitive these imported files are (public, internal, or restricted). Default is internal. Sources marked restricted can only be sent to local models (such as Ollama) or providers you explicitly allow in your project's data policy.",
        default: "internal",
        enum: ["public", "internal", "restricted"],
      },
    },
  },
}

/** Reads the list of preset names, throwing on an unknown name; duplicates are dropped and an empty list gives undefined. */
function parseSettingsPresets(raw: unknown): PluginSettingsPresetId[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error('Manifest "configuration.presets" must be an array of preset names')
  }
  const out: PluginSettingsPresetId[] = []
  for (const item of raw) {
    if (typeof item !== "string" || !ALLOWED_SETTINGS_PRESETS.some((p) => p === item)) {
      throw new Error(`Unknown configuration preset "${String(item)}"`)
    }
    const preset = item as PluginSettingsPresetId
    if (!out.includes(preset)) out.push(preset)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Combines the preset settings with the plugin's own settings, where the plugin's fields win. Builds setting
 * groups in a fixed order, unless the plugin brings its own groups.
 */
export function mergeConfigWithPresets(
  presets: readonly PluginSettingsPresetId[] | undefined,
  customSchema: PluginConfigSchema | null,
  customUiSchema: PluginUiSchema | null,
): { configSchema: PluginConfigSchema | null; uiSchema: PluginUiSchema | null } {
  if (!presets || presets.length === 0) {
    return { configSchema: customSchema, uiSchema: customUiSchema }
  }

  const presetProps: Record<string, PluginConfigProperty> = {}
  const presetGroupOrder: string[] = []
  const presetGroupFields = new Map<string, string[]>()

  for (const presetId of presets) {
    const def = PRESET_DEFINITIONS[presetId]
    if (!presetGroupOrder.includes(def.groupTitle)) {
      presetGroupOrder.push(def.groupTitle)
    }
    const groupList = presetGroupFields.get(def.groupTitle) ?? []
    for (const [key, prop] of Object.entries(def.properties)) {
      presetProps[key] = { ...prop }
      if (!groupList.includes(key)) groupList.push(key)
    }
    presetGroupFields.set(def.groupTitle, groupList)
  }

  const customProps = customSchema?.properties ?? {}
  const mergedProps: Record<string, PluginConfigProperty> = {}

  // Put custom plugin-specific fields first, overriding any preset field with the same key.
  for (const [key, prop] of Object.entries(customProps)) {
    mergedProps[key] = presetProps[key] ? { ...presetProps[key], ...prop } : { ...prop }
  }
  for (const [key, prop] of Object.entries(presetProps)) {
    if (!Object.prototype.hasOwnProperty.call(mergedProps, key)) {
      mergedProps[key] = { ...prop }
    }
  }

  const configSchema: PluginConfigSchema = {
    type: "object",
    properties: mergedProps,
    required: customSchema?.required ? [...customSchema.required] : [],
  }

  if (customUiSchema && customUiSchema.groups.length > 0) {
    return { configSchema, uiSchema: customUiSchema }
  }

  const CANONICAL_GROUP_ORDER = [
    "Source",
    "Sync window",
    "AI filtering",
    "Privacy and safety",
  ]
  const orderedPresetTitles = [
    ...CANONICAL_GROUP_ORDER.filter((t) => presetGroupOrder.includes(t)),
    ...presetGroupOrder.filter((t) => !CANONICAL_GROUP_ORDER.includes(t)),
  ]

  const customOnlyKeys = Object.keys(customProps).filter(
    (k) => !Object.prototype.hasOwnProperty.call(presetProps, k),
  )
  const groups: PluginUiGroup[] = []
  if (customOnlyKeys.length > 0) {
    groups.push({ title: "Connector options", fields: customOnlyKeys })
  }
  for (const title of orderedPresetTitles) {
    const fields = (presetGroupFields.get(title) ?? []).filter((f) =>
      Object.prototype.hasOwnProperty.call(mergedProps, f),
    )
    if (fields.length > 0) {
      groups.push({ title, fields })
    }
  }
  return {
    configSchema,
    uiSchema: groups.length > 0 ? { groups } : null,
  }
}

export const KNOWN_PROMPT_PLACEHOLDERS = [
  "project",
  "projectPath",
  "today",
  "language",
  // Filled only in triage prompts (see src/lib/triage-prompts.ts).
  "owner",
  "hr-material",
  "notes",
  "projects",
  "json-only",
  "verdict-format",
] as const

/** Returns the trimmed text value of a field, and throws when it is missing or empty. */
function requireString(obj: Record<string, unknown>, key: string, context: string): string {
  const val = obj[key]
  if (typeof val !== "string" || val.trim() === "") {
    throw new Error(`${context}: "${key}" must be a non-empty string`)
  }
  return val.trim()
}

/** Returns the path with forward slashes, and throws when it is absolute or could leave the plugin folder. */
export function assertSafePackageRelPath(relPath: string, label: string): string {
  const normalized = relPath.replace(/\\/g, "/").trim()
  if (normalized === ".") return "."
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error(`Invalid ${label} "${relPath}": must stay inside the plugin folder`)
  }
  return normalized
}

/** Tells whether a value is one of the known plugin kinds. */
function isPluginKind(val: unknown): val is PluginKind {
  return typeof val === "string" && ALLOWED_KINDS.some((k) => k === val)
}

/** Tells whether a value is one of the known ways to start a plugin process. */
function isRuntimeKind(val: unknown): val is PluginRuntimeKind {
  return typeof val === "string" && ALLOWED_RUNTIMES.some((k) => k === val)
}

/** Tells whether a value is a settings field type that the settings form supports. */
function isFieldType(val: unknown): val is PluginFieldType {
  return typeof val === "string" && ALLOWED_FIELD_TYPES.some((k) => k === val)
}

/** Tells whether a value is a known settings field format, such as `secret` or `path`. */
function isFieldFormat(val: unknown): val is PluginFieldFormat {
  return typeof val === "string" && ALLOWED_FORMATS.some((k) => k === val)
}

/**
 * Reads how to start the plugin. A Node plugin needs an entry script (or takes the first argument);
 * other kinds need a program, where `python` and `uv` have a default.
 */
function parseRuntime(raw: unknown): PluginRuntimeSpec {
  if (!isRecord(raw)) {
    throw new Error('Manifest "runtime" must be an object')
  }
  const kind = raw.kind
  if (!isRuntimeKind(kind)) {
    throw new Error('Manifest "runtime.kind" must be "node", "process", "python", or "uv"')
  }
  const args: string[] = []
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every((item) => typeof item === "string")) {
      throw new Error('Manifest "runtime.args" must be an array of strings')
    }
    for (const item of raw.args) {
      if (typeof item === "string") args.push(item)
    }
  }
  const workingDirectory = typeof raw.workingDirectory === "string"
    ? assertSafePackageRelPath(raw.workingDirectory, "runtime.workingDirectory")
    : "."

  let nodeVersion: string | undefined
  if (typeof raw.nodeVersion === "string" && raw.nodeVersion.trim()) {
    nodeVersion = raw.nodeVersion.trim()
  } else if (isRecord(raw.requirements) && typeof raw.requirements.node === "string") {
    nodeVersion = raw.requirements.node.trim()
  }

  if (kind === "node") {
    const entryRaw = typeof raw.entry === "string" ? raw.entry : args[0]
    if (!entryRaw) {
      throw new Error('Node plugin manifest requires "runtime.entry" (for example "worker.mjs")')
    }
    const entry = assertSafePackageRelPath(entryRaw, "runtime.entry")
    const restArgs = typeof raw.entry === "string" ? args : args.slice(1)
    return { kind, entry, args: restArgs, workingDirectory, nodeVersion }
  }

  const defaultExe = kind === "python" ? "python" : kind === "uv" ? "uv" : undefined
  const executable = typeof raw.executable === "string" && raw.executable.trim()
    ? raw.executable.trim()
    : defaultExe
  if (!executable) {
    throw new Error(`Manifest "runtime.executable" is required for runtime "${kind}"`)
  }
  return { kind, executable, args, workingDirectory, nodeVersion }
}

/** Reads the plugin's commands; without a list the plugin gets one "Run now" command. Throws on bad or repeated ids. */
function parseCommands(raw: unknown): PluginCommandSpec[] {
  if (raw === undefined) {
    return [{ id: "run", title: "Run now", supportsCancel: true, preview: false, resumable: false }]
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Manifest "commands" must be a non-empty array')
  }
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`Manifest command at index ${idx} must be an object`)
    const id = requireString(item, "id", `commands[${idx}]`)
    if (!PLUGIN_ID_RE.test(id)) {
      throw new Error(`Invalid command id "${id}"`)
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate command id "${id}"`)
    }
    seen.add(id)
    const title = requireString(item, "title", `commands[${idx}]`)
    return {
      id,
      title,
      description: typeof item.description === "string" ? item.description.trim() : undefined,
      supportsCancel: item.supportsCancel !== false,
      preview: item.preview === true || id === "preview",
      resumable: item.resumable === true,
    }
  })
}

/** Reads the plugin's prompt files; an unknown model role falls back to `light`. */
function parsePrompts(raw: unknown): PluginPromptSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Manifest "prompts" must be an array')
  return raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`prompts[${idx}] must be an object`)
    const id = requireString(item, "id", `prompts[${idx}]`)
    const title = requireString(item, "title", `prompts[${idx}]`)
    const file = assertSafePackageRelPath(requireString(item, "file", `prompts[${idx}]`), `prompts[${idx}].file`)
    const roleRaw = item.role
    const role: "light" | "medium" | "heavy" | "vision" =
      roleRaw === "medium" || roleRaw === "heavy" || roleRaw === "vision" ? roleRaw : "light"
    return {
      id,
      title,
      file,
      role,
      description: typeof item.description === "string" ? item.description.trim() : undefined,
    }
  })
}

/** Reads an optional list of texts, trimming each one and dropping empty ones; throws when it is not a list of texts. */
function stringList(raw: unknown, field: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) {
    throw new Error(`Manifest "${field}" must be an array of strings`)
  }
  const out: string[] = []
  for (const x of raw) {
    if (typeof x === "string" && x.trim()) out.push(x.trim())
  }
  return out
}

const ALLOWED_DOMAIN_EVENTS: readonly WikiDomainEventType[] = [
  "app.startup",
  "source.accepted",
  "ingest.completed",
  "pages.changed",
  "pages.searchable",
  "review.resolved",
  "timer.fired",
  "calendar.fired",
  "activity.completed",
]

const ALLOWED_TAGS: readonly ActivityCategoryTag[] = [
  "connector",
  "content-generation",
  "librarian",
  "maintenance",
]

/** Tells whether a value is a wiki event that a plugin may subscribe to. */
function isDomainEvent(val: unknown): val is WikiDomainEventType {
  return typeof val === "string" && ALLOWED_DOMAIN_EVENTS.some((e) => e === val)
}

/** Tells whether a value is one of the known Activity category tags. */
function isActivityCategoryTag(val: unknown): val is ActivityCategoryTag {
  return typeof val === "string" && ALLOWED_TAGS.some((t) => t === val)
}

/** Returns the plugin's own tags, or guesses them from its kinds when it has none. */
export function inferPluginTags(manifest: Pick<PluginManifest, "kinds" | "tags">): ActivityCategoryTag[] {
  if (manifest.tags && manifest.tags.length > 0) return manifest.tags
  const derived = new Set<ActivityCategoryTag>()
  for (const kind of manifest.kinds) {
    if (kind === "importer") derived.add("connector")
    else if (kind === "librarian") derived.add("librarian")
    else if (kind === "tool") derived.add("content-generation")
  }
  if (derived.size === 0) derived.add("content-generation")
  return Array.from(derived)
}

/**
 * Reads the events a plugin wants to react to, accepting both the old and the new field names.
 * Fills in defaults, such as a 2 second wait to group events and the `run` command.
 */
function parseSubscriptions(raw: unknown): PluginSubscriptionSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Manifest "subscriptions" must be an array')
  return raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`subscriptions[${idx}] must be an object`)
    const id = requireString(item, "id", `subscriptions[${idx}]`)
    const afterActivities = stringList(item.afterActivities, `subscriptions[${idx}].afterActivities`)
    const rawEvents = Array.isArray(item.events) ? item.events : []
    const events: WikiDomainEventType[] = []
    for (const ev of rawEvents) {
      if (!isDomainEvent(ev)) {
        throw new Error(`Unknown subscription event "${String(ev)}" in "${id}"`)
      }
      events.push(ev)
    }
    if (afterActivities.length > 0 && !events.includes("activity.completed")) {
      events.push("activity.completed")
    }
    if (events.length === 0) {
      throw new Error(`Subscription "${id}" must list at least one event`)
    }
    const delivery = isRecord(item.delivery) ? item.delivery : null
    const debounceMs = typeof item.debounceMs === "number"
      ? Math.max(0, item.debounceMs)
      : delivery && typeof delivery.debounceSeconds === "number"
        ? Math.max(0, delivery.debounceSeconds * 1_000)
        : 2_000
    const minIntervalMs = typeof item.minIntervalMs === "number"
      ? Math.max(0, item.minIntervalMs)
      : 0
    const timerObj = isRecord(item.timer) ? item.timer : null
    const everySeconds = typeof item.everySeconds === "number"
      ? item.everySeconds
      : timerObj && typeof timerObj.everySeconds === "number"
        ? timerObj.everySeconds
        : undefined
    const minCumulativeCount = typeof item.minCumulativeCount === "number" && item.minCumulativeCount > 1
      ? Math.floor(item.minCumulativeCount)
      : undefined
    const useDecisionStep = item.useDecisionStep === true || item.handler === "events.evaluate"
    return {
      id,
      events,
      command: typeof item.command === "string" && item.command.trim() ? item.command.trim() : "run",
      pathPrefixes: stringList(item.pathPrefixes, `subscriptions[${idx}].pathPrefixes`),
      ignoreAuthors: stringList(item.ignoreAuthors, `subscriptions[${idx}].ignoreAuthors`),
      afterActivities: afterActivities.length > 0 ? afterActivities : undefined,
      minCumulativeCount,
      debounceMs,
      minIntervalMs,
      everySeconds,
      useDecisionStep,
      enabledByDefault: item.enabledByDefault !== false,
    }
  })
}

const PROTECTED_PROJECT_DOTFILES = new Set([
  ".llm-wiki/project.json",
  ".llm-wiki/api-token.json",
  ".llm-wiki/ingest-queue.json",
  ".llm-wiki/file-change-queue.json",
  ".llm-wiki/file-snapshot.json",
  ".llm-wiki/runs.json",
])

/**
 * Checks the path of a JSON file that a plugin manages: a relative `.json` path that stays inside its folder.
 * Project files must sit in `.llm-wiki/` and may not be one of the app's own files.
 */
export function assertSafeManagedFilePath(
  relPath: string,
  scope: PluginManagedFileScope,
  label: string,
): string {
  const normalized = relPath.replace(/\\/g, "/").trim()
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((part) => part === ".." || part === "") ||
    !normalized.toLowerCase().endsWith(".json")
  ) {
    throw new Error(`Invalid ${label} "${relPath}": must be a safe relative .json file path`)
  }
  if (scope === "project") {
    if (!normalized.startsWith(".llm-wiki/")) {
      throw new Error(
        `Invalid ${label} "${relPath}": project-scoped managed files must live inside .llm-wiki/`,
      )
    }
    if (PROTECTED_PROJECT_DOTFILES.has(normalized.toLowerCase())) {
      throw new Error(`Invalid ${label} "${relPath}": core project file cannot be claimed as a plugin managed file`)
    }
  } else if (normalized.split("/").some((part) => part.startsWith("."))) {
    throw new Error(`Invalid ${label} "${relPath}": plugin-scoped managed files may not use hidden path segments`)
  }
  return normalized
}

/** Reads the JSON files a plugin manages, and makes a default header text when the manifest gives none. */
function parseManagedFiles(raw: unknown): PluginManagedFileSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Manifest "managedFiles" must be an array')
  const seenIds = new Set<string>()
  const specs = raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`managedFiles[${idx}] must be an object`)
    const id = requireString(item, "id", `managedFiles[${idx}]`)
    if (!PLUGIN_ID_RE.test(id)) {
      throw new Error(`Invalid managedFiles id "${id}"`)
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate managedFiles id "${id}"`)
    }
    seenIds.add(id)
    const title = requireString(item, "title", `managedFiles[${idx}]`)
    const scope: PluginManagedFileScope = item.scope === "plugin" ? "plugin" : "project"
    const filePath = assertSafeManagedFilePath(
      requireString(item, "path", `managedFiles[${idx}]`),
      scope,
      `managedFiles[${idx}].path`,
    )
    const description = typeof item.description === "string" ? item.description.trim() : undefined
    const help = typeof item.help === "string" ? item.help.trim() : undefined
    const rawHeader = Array.isArray(item.defaultHeader)
      ? item.defaultHeader.filter((x): x is string => typeof x === "string")
      : typeof item.defaultHeader === "string"
        ? item.defaultHeader.split(/\r?\n/)
        : []
    const defaultHeader = rawHeader.length > 0
      ? rawHeader
      : [
          `${title} (${filePath})`,
          ...(description ? [description] : []),
          "Comments (// or /* ... */) and trailing commas are allowed and preserved.",
        ]
    const defaultContent = item.defaultContent !== undefined ? item.defaultContent : {}
    const suggestsFor = parseSuggestionTarget(item.suggestsFor, `managedFiles[${idx}].suggestsFor`)
    return {
      id,
      title,
      path: filePath,
      scope,
      description,
      help,
      defaultHeader,
      defaultContent,
      ...(suggestsFor ? { suggestsFor } : {}),
    }
  })
  // A suggestion file must point at another managed file of the same plugin.
  for (const spec of specs) {
    const target = spec.suggestsFor?.file
    if (target && (target === spec.id || !seenIds.has(target))) {
      throw new Error(`managedFiles "${spec.id}".suggestsFor.file "${target}" must be another managed file of this plugin`)
    }
  }
  return specs
}

/** Reads `suggestsFor` of a managed file: the target file id and the list that accepted suggestions go to. */
function parseSuggestionTarget(raw: unknown, where: string): PluginManagedFileSuggestionTarget | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${where} must be an object`)
  const file = requireString(raw, "file", where)
  const list = requireString(raw, "list", where)
  if (!PLUGIN_ID_RE.test(file)) throw new Error(`${where}.file "${file}" is not a managed file id`)
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(list)) throw new Error(`${where}.list "${list}" is not a valid list name`)
  const applyCommand = raw.applyCommand === undefined ? undefined : requireString(raw, "applyCommand", where)
  return applyCommand ? { file, list, applyCommand } : { file, list }
}

/** Reads the plugin's own panels (small web pages shown in the app); each entry file must stay in the plugin folder. */
function parsePanels(raw: unknown): PluginPanelSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Manifest "panels" must be an array')
  return raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`panels[${idx}] must be an object`)
    const id = requireString(item, "id", `panels[${idx}]`)
    const title = requireString(item, "title", `panels[${idx}]`)
    const entry = assertSafePackageRelPath(
      requireString(item, "entry", `panels[${idx}]`),
      `panels[${idx}].entry`,
    )
    return { id, title, entry }
  })
}

/**
 * Checks a parsed `plugin.json` and returns it in a clean form, with defaults filled in.
 * Throws a readable error on the first problem, for example a bad id or an unsupported protocol version.
 */
export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!isRecord(raw)) {
    throw new Error("Plugin manifest must be a JSON object")
  }
  if (raw.manifestVersion !== 1) {
    throw new Error(`Unsupported manifestVersion "${String(raw.manifestVersion)}" (expected 1)`)
  }
  const id = requireString(raw, "id", "plugin.json")
  if (id.includes(":")) {
    throw new Error(`Plugin id "${id}" may not contain colons`)
  }
  if (!PLUGIN_ID_RE.test(id)) {
    throw new Error(
      `Invalid plugin id "${id}": use lowercase letters, digits, '.', '-', or '_' (up to 64 characters)`,
    )
  }
  const name = requireString(raw, "name", "plugin.json")
  const version = requireString(raw, "version", "plugin.json")

  const protoMajor = typeof raw.protocolVersion === "number"
    ? raw.protocolVersion
    : isRecord(raw.pluginApi) && typeof raw.pluginApi.major === "number"
      ? raw.pluginApi.major
      : 1
  if (protoMajor !== 1) {
    throw new Error(
      `Plugin "${id}" requires protocol version ${String(protoMajor)}, but this app speaks version 1`,
    )
  }

  const rawKinds = Array.isArray(raw.kinds) ? raw.kinds : ["tool"]
  const kinds: PluginKind[] = []
  for (const k of rawKinds) {
    if (!isPluginKind(k)) {
      throw new Error(`Unknown plugin kind "${String(k)}"`)
    }
    kinds.push(k)
  }
  if (kinds.length === 0) kinds.push("tool")

  let tags: ActivityCategoryTag[] | undefined
  if (Array.isArray(raw.tags)) {
    const parsedTags: ActivityCategoryTag[] = []
    for (const t of raw.tags) {
      if (!isActivityCategoryTag(t)) {
        throw new Error(`Unknown plugin tag "${String(t)}"`)
      }
      if (!parsedTags.includes(t)) parsedTags.push(t)
    }
    if (parsedTags.length > 0) tags = parsedTags
  }

  const enabledByDefault = raw.enabledByDefault !== false
  const runtime = parseRuntime(raw.runtime)
  const commands = parseCommands(raw.commands)
  const capabilities = stringList(raw.capabilities, "capabilities")
  const resources = stringList(raw.resources, "resources")
  const healthCheck = raw.healthCheck === true
  const prompts = parsePrompts(raw.prompts)
  const subscriptions = parseSubscriptions(raw.subscriptions)
  const rawPanels = raw.panels !== undefined
    ? raw.panels
    : isRecord(raw.contributes)
      ? raw.contributes.panels
      : undefined
  const panels = parsePanels(rawPanels)
  const managedFiles = parseManagedFiles(raw.managedFiles)
  for (const file of managedFiles) {
    const applyCommand = file.suggestsFor?.applyCommand
    if (applyCommand && !commands.some((c) => c.id === applyCommand)) {
      throw new Error(`managedFiles "${file.id}".suggestsFor.applyCommand "${applyCommand}" is not a command of this plugin`)
    }
  }

  let configuration: PluginManifest["configuration"]
  if (isRecord(raw.configuration)) {
    const presets = parseSettingsPresets(raw.configuration.presets)
    const schema = typeof raw.configuration.schema === "string"
      ? assertSafePackageRelPath(raw.configuration.schema, "configuration.schema")
      : undefined
    const uiSchema = typeof raw.configuration.uiSchema === "string"
      ? assertSafePackageRelPath(raw.configuration.uiSchema, "configuration.uiSchema")
      : undefined
    const defaults = isRecord(raw.configuration.defaults)
      ? { ...raw.configuration.defaults }
      : {}
    configuration = { presets, schema, uiSchema, defaults }
  }

  const schemaAddendum = typeof raw.schemaAddendum === "string" && raw.schemaAddendum.trim()
    ? assertSafePackageRelPath(raw.schemaAddendum, "schemaAddendum")
    : undefined

  return {
    manifestVersion: 1,
    id,
    name,
    version,
    description: typeof raw.description === "string" ? raw.description.trim() : undefined,
    protocolVersion: 1,
    kinds,
    tags,
    enabledByDefault,
    runtime,
    commands,
    capabilities,
    resources,
    healthCheck,
    configuration,
    prompts,
    subscriptions,
    panels,
    ...(managedFiles.length > 0 ? { managedFiles } : {}),
    schemaAddendum,
  }
}

/** Reads a plugin's settings description (a JSON Schema object); throws on a field type the form cannot show. */
export function parsePluginConfigSchema(raw: unknown): PluginConfigSchema {
  if (!isRecord(raw) || raw.type !== "object" || !isRecord(raw.properties)) {
    throw new Error('Config schema must be a JSON Schema object with "type": "object" and "properties"')
  }
  const properties: Record<string, PluginConfigProperty> = {}
  for (const [key, propRaw] of Object.entries(raw.properties)) {
    if (!isRecord(propRaw)) continue
    const fieldType = propRaw.type
    if (!isFieldType(fieldType)) {
      throw new Error(`Config field "${key}" has unsupported type "${String(fieldType)}"`)
    }
    let enumValues: string[] | undefined
    if (Array.isArray(propRaw.enum) && propRaw.enum.every((v) => typeof v === "string")) {
      enumValues = propRaw.enum.filter((v): v is string => typeof v === "string")
    }
    const format = isFieldFormat(propRaw.format) ? propRaw.format : undefined
    properties[key] = {
      type: fieldType,
      title: typeof propRaw.title === "string" ? propRaw.title : undefined,
      description: typeof propRaw.description === "string" ? propRaw.description : undefined,
      help: typeof propRaw.help === "string" ? propRaw.help : undefined,
      default: propRaw.default,
      enum: enumValues,
      minimum: typeof propRaw.minimum === "number" ? propRaw.minimum : undefined,
      maximum: typeof propRaw.maximum === "number" ? propRaw.maximum : undefined,
      format,
    }
  }
  const required = Array.isArray(raw.required)
    ? raw.required.filter((r): r is string => typeof r === "string")
    : []
  return { type: "object", properties, required }
}

/** Reads how the settings form groups its fields; anything malformed is skipped instead of causing an error. */
export function parsePluginUiSchema(raw: unknown): PluginUiSchema {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) {
    return { groups: [] }
  }
  const groups: PluginUiGroup[] = []
  for (const g of raw.groups) {
    if (!isRecord(g) || typeof g.title !== "string" || !Array.isArray(g.fields)) continue
    groups.push({
      title: g.title,
      fields: g.fields.filter((f): f is string => typeof f === "string"),
    })
  }
  return { groups }
}

/** Reads a version such as "v22.1" as three numbers, with missing parts as 0; returns null when it is not a version. */
function parseSemverTuple(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/i, "")
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(cleaned)
  if (!m) return null
  return [Number(m[1]), Number(m[2] ?? "0"), Number(m[3] ?? "0")]
}

/** Compares two versions: negative when `a` is older, 0 when equal, positive when `a` is newer. */
function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

/**
 * Checks whether the app's Node version meets a plugin's `>=` or `^` requirement. An unreadable app
 * version passes; an unreadable requirement fails with a reason.
 */
export function checkNodeVersionRequirement(
  requirement: string | undefined,
  currentNodeVersion: string,
): { ok: true } | { ok: false; reason: string } {
  if (!requirement) return { ok: true }
  const current = parseSemverTuple(currentNodeVersion)
  if (!current) return { ok: true }

  const trimmed = requirement.trim()
  const geMatch = /^>=\s*(.+)$/.exec(trimmed)
  const caretMatch = /^\^\s*(.+)$/.exec(trimmed)
  const minRaw = geMatch ? geMatch[1] : caretMatch ? caretMatch[1] : trimmed
  const min = parseSemverTuple(minRaw)
  if (!min) {
    return { ok: false, reason: `Invalid Node version requirement "${requirement}"` }
  }
  if (compareSemver(current, min) < 0) {
    return {
      ok: false,
      reason: `Needs Node ${requirement}, while this app ships Node ${currentNodeVersion}`,
    }
  }
  if (caretMatch && current[0] !== min[0]) {
    return {
      ok: false,
      reason: `Needs Node ${requirement}, while this app ships Node ${currentNodeVersion}`,
    }
  }
  return { ok: true }
}

/** Returns, sorted, the `{{name}}` placeholders in a prompt that the app does not know how to fill. */
export function validatePromptPlaceholders(
  promptText: string,
  allowed: readonly string[] = KNOWN_PROMPT_PLACEHOLDERS,
): string[] {
  const allowedSet = new Set(allowed)
  const unknown = new Set<string>()
  for (const match of promptText.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
    const name = match[1]
    if (!allowedSet.has(name)) unknown.add(name)
  }
  return Array.from(unknown).sort()
}

/** Fills the `{{name}}` placeholders of a prompt from `values`; placeholders without a value stay as they are. */
export function renderPromptTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : full,
  )
}

/** Returns the names of the settings fields that hold secrets, which are stored apart from the other settings. */
export function secretFieldNames(schema: PluginConfigSchema | null): string[] {
  if (!schema) return []
  return Object.entries(schema.properties)
    .filter(([, prop]) => prop.format === "secret")
    .map(([key]) => key)
}

/** Collects the default settings from the schema and then the manifest, where the manifest wins; secrets are left out. */
export function schemaDefaults(
  manifest: PluginManifest,
  schema: PluginConfigSchema | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (schema) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (prop.format === "secret") continue
      if (prop.default !== undefined) {
        out[key] = prop.default
      }
    }
  }
  if (manifest.configuration?.defaults) {
    for (const [key, val] of Object.entries(manifest.configuration.defaults)) {
      if (schema?.properties[key]?.format === "secret") continue
      out[key] = val
    }
  }
  return out
}

/** Checks saved settings against the settings description and returns readable error messages; secrets are not checked. */
export function validateSettingsAgainstSchema(
  values: Record<string, unknown>,
  schema: PluginConfigSchema | null,
): string[] {
  if (!schema) return []
  const errors: string[] = []
  for (const reqKey of schema.required) {
    const prop = schema.properties[reqKey]
    if (prop?.format === "secret") continue
    const val = values[reqKey]
    if (val === undefined || val === null || val === "") {
      errors.push(`"${prop?.title ?? reqKey}" is required`)
    }
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (prop.format === "secret") continue
    const val = values[key]
    if (val === undefined || val === null) continue
    if (prop.type === "string" && typeof val !== "string") {
      errors.push(`"${prop.title ?? key}" must be text`)
    } else if ((prop.type === "number" || prop.type === "integer") && typeof val !== "number") {
      errors.push(`"${prop.title ?? key}" must be a number`)
    } else if (prop.type === "integer" && typeof val === "number" && !Number.isInteger(val)) {
      errors.push(`"${prop.title ?? key}" must be a whole number`)
    } else if (prop.type === "boolean" && typeof val !== "boolean") {
      errors.push(`"${prop.title ?? key}" must be true or false`)
    } else if (prop.type === "array") {
      if (!Array.isArray(val)) {
        errors.push(`"${prop.title ?? key}" must be a list`)
      } else if (prop.format === "folder-list") {
        for (const entry of val) {
          if (typeof entry === "string") continue
          if (!isRecord(entry) || typeof entry.path !== "string") {
            errors.push(`"${prop.title ?? key}" entries must have a folder path`)
            break
          }
          if (entry.includeSubdirs !== undefined && typeof entry.includeSubdirs !== "boolean") {
            errors.push(`"${prop.title ?? key}" includeSubdirs must be true or false`)
            break
          }
        }
      }
    }
    if (typeof val === "number") {
      if (prop.minimum !== undefined && val < prop.minimum) {
        errors.push(`"${prop.title ?? key}" must be at least ${prop.minimum}`)
      }
      if (prop.maximum !== undefined && val > prop.maximum) {
        errors.push(`"${prop.title ?? key}" must be at most ${prop.maximum}`)
      }
    }
    if (typeof val === "string" && prop.enum && !prop.enum.includes(val)) {
      errors.push(`"${prop.title ?? key}" must be one of: ${prop.enum.join(", ")}`)
    }
  }
  return errors
}
