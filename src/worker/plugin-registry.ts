/**
 * Keeps track of the installed plugins in the background worker. It reads each plugin's folder
 * (plugin.json, its settings schemas and its prompts), installs and removes plugins, and turns
 * them on or off per project.
 *
 * It also stores the files that belong to plugins outside their folders: their settings, their
 * saved state per project, and the trigger settings and run state of the automatic activities.
 */
import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  ensureCommentHeaderOnRawJson,
  parseCommentedJson,
  stringifyCommentedJson,
} from "@/lib/commented-json"
import { normalizePath } from "@/lib/path-utils"
import type { AutomationStateStore } from "@/lib/plugins/automation"
import {
  assertSafeManagedFilePath,
  assertSafePackageRelPath,
  isPluginEnabledForProject,
  mergeConfigWithPresets,
  parsePluginConfigSchema,
  parsePluginManifest,
  parsePluginUiSchema,
  schemaDefaults,
  secretFieldNames,
  validatePromptPlaceholders,
  validateSettingsAgainstSchema,
  type InstalledPluginSummary,
  type PluginConfigSchema,
  type PluginManagedFileSpec,
  type PluginManifest,
  type PluginUiSchema,
} from "@/lib/plugins/manifest"
import { buildIsolatedPanelSrcDoc } from "@/lib/plugins/panel-bridge"
import {
  emptyTriggerRuntimeState,
  normalizeActivityTriggerConfig,
  normalizeTriggerRuntimeState,
  type ActivityTriggerConfig,
  type ActivityTriggerRuntimeState,
} from "@/lib/plugins/trigger-schedule"
import { isRecord } from "@/rpc/params"

export type { ActivityTriggerConfig, ActivityTriggerRuntimeState }

interface RegistryEntry {
  id: string
  enabled: boolean
  disabledProjects?: string[]
  bundled?: boolean
  installedAt: string
  packageDir: string
}

interface StoredPluginSettings {
  revision: number
  global: Record<string, unknown>
  projects: Record<string, Record<string, unknown>>
  prompts: {
    global: Record<string, string>
    projects: Record<string, Record<string, string>>
  }
}

export interface PluginSettingsSnapshot {
  pluginId: string
  revision: number
  defaults: Record<string, unknown>
  global: Record<string, unknown>
  project: Record<string, unknown>
  effective: Record<string, unknown>
  defaultPrompts: Record<string, string>
  effectivePrompts: Record<string, string>
}

/** Reads a JSON file that may contain comments. */
async function readJsonFile(filePath: string): Promise<unknown> {
  const text = await fs.readFile(filePath, "utf8")
  return parseCommentedJson(text)
}

/** Writes a file through a temporary file and a rename, so a crash never leaves a half-written file. */
async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, content, "utf8")
  await fs.rename(tmp, filePath)
}

/** Writes data as indented JSON in the same safe way as writeTextAtomic. */
async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`)
}

/** Tells whether a file or folder exists, without throwing when it does not. */
async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** Keeps only the prompts that differ from `base`, so a prompt saved unchanged keeps following later updates of it. */
export function promptOverrides(prompts: Record<string, string>, base: Record<string, string>): Record<string, string> {
  const normalize = (text: string) => text.replace(/\r\n/g, "\n").trim()
  return Object.fromEntries(
    Object.entries(prompts).filter(([id, text]) => base[id] === undefined || normalize(text) !== normalize(base[id])),
  )
}

/**
 * Reads and checks a plugin folder: its plugin.json, entry file, settings schemas and prompt files.
 * Throws when a required file is missing; unknown prompt placeholders only give warnings.
 */
async function loadPackageFromDir(
  packageDir: string,
  enabled: boolean,
  installedAt: string,
): Promise<InstalledPluginSummary> {
  const manifestPath = path.join(packageDir, "plugin.json")
  if (!(await pathExists(manifestPath))) {
    throw new Error(`No plugin.json found in "${packageDir}"`)
  }
  const manifest = parsePluginManifest(await readJsonFile(manifestPath))

  if (manifest.runtime.kind === "node" && manifest.runtime.entry) {
    const entryFull = path.join(packageDir, manifest.runtime.workingDirectory, manifest.runtime.entry)
    if (!(await pathExists(entryFull))) {
      throw new Error(`Entry file "${manifest.runtime.entry}" was not found in the plugin folder`)
    }
  }

  let configSchema: PluginConfigSchema | null = null
  const schemaRel = manifest.configuration?.schema ?? "schemas/config.json"
  const schemaFull = path.join(packageDir, assertSafePackageRelPath(schemaRel, "configuration.schema"))
  if (await pathExists(schemaFull)) {
    configSchema = parsePluginConfigSchema(await readJsonFile(schemaFull))
  } else if (manifest.configuration?.schema) {
    throw new Error(`Declared config schema "${manifest.configuration.schema}" was not found`)
  }

  let uiSchema: PluginUiSchema | null = null
  const uiSchemaRel = manifest.configuration?.uiSchema ?? "schemas/config-ui.json"
  const uiSchemaFull = path.join(packageDir, assertSafePackageRelPath(uiSchemaRel, "configuration.uiSchema"))
  if (await pathExists(uiSchemaFull)) {
    uiSchema = parsePluginUiSchema(await readJsonFile(uiSchemaFull))
  }

  const merged = mergeConfigWithPresets(
    manifest.configuration?.presets,
    configSchema,
    uiSchema,
  )
  configSchema = merged.configSchema
  uiSchema = merged.uiSchema

  const defaultPrompts: Record<string, string> = {}
  const promptWarnings: string[] = []
  for (const promptSpec of manifest.prompts) {
    const promptPath = path.join(packageDir, promptSpec.file)
    if (!(await pathExists(promptPath))) {
      throw new Error(`Prompt file "${promptSpec.file}" for "${promptSpec.id}" was not found`)
    }
    const text = await fs.readFile(promptPath, "utf8")
    defaultPrompts[promptSpec.id] = text
    const unknown = validatePromptPlaceholders(text)
    if (unknown.length > 0) {
      promptWarnings.push(
        `Prompt "${promptSpec.title}" uses unknown placeholders: ${unknown.map((u) => `{{${u}}}`).join(", ")}`,
      )
    }
  }

  return {
    manifest,
    enabled,
    installedAt,
    packageDir: normalizePath(packageDir),
    configSchema,
    uiSchema,
    defaultPrompts,
    promptWarnings,
  }
}

export class PluginRegistry {
  private readonly rootDir: string
  private readonly bundledDir?: string
  private readonly loaded = new Map<string, InstalledPluginSummary>()
  private readonly pinnedDirs = new Map<string, number>()
  private readonly runtimeStates = new Map<string, ActivityTriggerRuntimeState>()
  private runtimeStateWriteChain: Promise<void> = Promise.resolve()
  private initialized = false

  constructor(rootDir: string, bundledDir?: string) {
    this.rootDir = rootDir
    this.bundledDir = bundledDir && bundledDir.trim() ? bundledDir.trim() : undefined
  }

  private get registryFile(): string {
    return path.join(this.rootDir, "registry.json")
  }

  private get triggersFile(): string {
    return path.join(this.rootDir, "automation-triggers.json")
  }

  private get automationStateFile(): string {
    return path.join(this.rootDir, "automation-state.json")
  }

  private settingsFile(pluginId: string): string {
    return path.join(this.rootDir, "settings", `${pluginId}.json`)
  }

  private stateFile(pluginId: string, projectPath: string): string {
    const key = createHash("sha256").update(normalizePath(projectPath)).digest("hex").slice(0, 16)
    return path.join(this.rootDir, "state", pluginId, `${key}.json`)
  }

  async ensureLoaded(): Promise<void> {
    if (this.initialized) return
    await this.reload()
  }

  async reload(): Promise<InstalledPluginSummary[]> {
    await fs.mkdir(path.join(this.rootDir, "packages"), { recursive: true })
    await fs.mkdir(path.join(this.rootDir, "settings"), { recursive: true })
    await fs.mkdir(path.join(this.rootDir, "state"), { recursive: true })
    await this.loadAutomationRuntimeStates()

    this.loaded.clear()
    let entries: RegistryEntry[] = []
    if (await pathExists(this.registryFile)) {
      try {
        const raw = await readJsonFile(this.registryFile)
        if (Array.isArray(raw)) {
          entries = raw.flatMap((item) => {
            if (
              isRecord(item) &&
              typeof item.id === "string" &&
              typeof item.packageDir === "string"
            ) {
              const disabledProjects = Array.isArray(item.disabledProjects)
                ? Array.from(
                    new Set(
                      item.disabledProjects
                        .filter((x): x is string => typeof x === "string" && x.trim() !== "")
                        .map((x) => normalizePath(x)),
                    ),
                  )
                : undefined
              return [{
                id: item.id,
                enabled: item.enabled !== false,
                ...(disabledProjects && disabledProjects.length > 0 ? { disabledProjects } : {}),
                bundled: item.bundled === true,
                installedAt: typeof item.installedAt === "string" ? item.installedAt : new Date().toISOString(),
                packageDir: item.packageDir,
              }]
            }
            return []
          })
        }
      } catch (err) {
        console.warn("[plugins] failed to read registry.json:", err)
      }
    }

    const bundledOverrides = new Map<string, { enabled: boolean; disabledProjects?: string[] }>()
    for (const entry of entries) {
      if (entry.bundled) {
        bundledOverrides.set(entry.id, {
          enabled: entry.enabled,
          disabledProjects: entry.disabledProjects,
        })
        continue
      }
      try {
        const summary = await loadPackageFromDir(entry.packageDir, entry.enabled, entry.installedAt)
        this.loaded.set(summary.manifest.id, {
          ...summary,
          ...(entry.disabledProjects && entry.disabledProjects.length > 0
            ? { disabledProjects: entry.disabledProjects }
            : {}),
        })
      } catch (err) {
        console.warn(`[plugins] skipping broken package "${entry.id}":`, err)
      }
    }

    if (this.bundledDir && (await pathExists(this.bundledDir))) {
      try {
        const children = await fs.readdir(this.bundledDir, { withFileTypes: true })
        for (const child of children) {
          if (!child.isDirectory()) continue
          const candidateDir = path.join(this.bundledDir, child.name)
          if (!(await pathExists(path.join(candidateDir, "plugin.json")))) continue
          try {
            const tempSummary = await loadPackageFromDir(candidateDir, true, "bundled")
            const id = tempSummary.manifest.id
            // User-installed package with the same id takes precedence over the bundled one.
            if (this.loaded.has(id)) continue
            const defaultEnabled = tempSummary.manifest.enabledByDefault !== false
            const override = bundledOverrides.get(id)
            const enabled = override ? override.enabled : defaultEnabled
            this.loaded.set(id, {
              ...tempSummary,
              enabled,
              ...(override?.disabledProjects && override.disabledProjects.length > 0
                ? { disabledProjects: override.disabledProjects }
                : {}),
              bundled: true,
            })
          } catch (err) {
            console.warn(`[plugins] skipping bundled package "${child.name}":`, err)
          }
        }
      } catch (err) {
        console.warn("[plugins] failed to scan bundled plugins folder:", err)
      }
    }

    this.initialized = true
    return this.list()
  }

  private async saveRegistry(): Promise<void> {
    const entries: RegistryEntry[] = Array.from(this.loaded.values()).map((item) => ({
      id: item.manifest.id,
      enabled: item.enabled,
      ...(item.disabledProjects && item.disabledProjects.length > 0
        ? { disabledProjects: item.disabledProjects }
        : {}),
      bundled: item.bundled === true ? true : undefined,
      installedAt: item.installedAt,
      packageDir: item.packageDir,
    }))
    await writeJsonAtomic(this.registryFile, entries)
  }

  list(): InstalledPluginSummary[] {
    return Array.from(this.loaded.values()).sort((a, b) =>
      a.manifest.name.localeCompare(b.manifest.name),
    )
  }

  get(pluginId: string): InstalledPluginSummary | undefined {
    return this.loaded.get(pluginId)
  }

  /** Pins a package directory while a run uses it, so upgrading does not delete files mid-run. */
  pinPackageDir(packageDir: string): () => void {
    const norm = normalizePath(packageDir)
    this.pinnedDirs.set(norm, (this.pinnedDirs.get(norm) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.pinnedDirs.get(norm) ?? 1) - 1
      if (next <= 0) this.pinnedDirs.delete(norm)
      else this.pinnedDirs.set(norm, next)
    }
  }

  async installFromFolder(sourceDir: string): Promise<InstalledPluginSummary> {
    await this.ensureLoaded()
    const resolvedSource = path.resolve(sourceDir)
    const validated = await loadPackageFromDir(resolvedSource, true, new Date().toISOString())
    const id = validated.manifest.id
    const safeVersion = validated.manifest.version.replace(/[^a-zA-Z0-9._-]/g, "_")
    const destDir = path.join(this.rootDir, "packages", id, `${safeVersion}-${Date.now()}`)

    await fs.mkdir(path.dirname(destDir), { recursive: true })
    await fs.cp(resolvedSource, destDir, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src)
        return base !== ".git" && base !== ".DS_Store"
      },
    })

    const previous = this.loaded.get(id)
    const enabled = previous ? previous.enabled : true
    const installed = await loadPackageFromDir(destDir, enabled, new Date().toISOString())
    this.loaded.set(id, {
      ...installed,
      ...(previous?.disabledProjects && previous.disabledProjects.length > 0
        ? { disabledProjects: previous.disabledProjects }
        : {}),
    })
    await this.saveRegistry()

    if (previous && !previous.bundled && previous.packageDir !== installed.packageDir) {
      if ((this.pinnedDirs.get(normalizePath(previous.packageDir)) ?? 0) === 0) {
        await fs.rm(previous.packageDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    return this.loaded.get(id) ?? installed
  }

  isEnabledForProject(pluginId: string, projectPath?: string): boolean {
    const existing = this.loaded.get(pluginId)
    if (!existing) return false
    return isPluginEnabledForProject(existing, projectPath)
  }

  async setEnabled(
    pluginId: string,
    enabled: boolean,
    options?: { scope?: "global" | "project"; projectPath?: string },
  ): Promise<InstalledPluginSummary> {
    await this.ensureLoaded()
    const existing = this.loaded.get(pluginId)
    if (!existing) throw new Error(`Plugin "${pluginId}" is not installed`)

    let updated: InstalledPluginSummary
    if (options?.scope === "project") {
      if (!options.projectPath || !options.projectPath.trim()) {
        throw new Error("projectPath is required when changing per-project plugin state")
      }
      const norm = normalizePath(options.projectPath)
      const lower = norm.toLowerCase()
      const current = (existing.disabledProjects ?? []).filter(
        (p) => normalizePath(p).toLowerCase() !== lower,
      )
      if (!enabled) {
        current.push(norm)
      }
      updated = {
        ...existing,
        disabledProjects: current.length > 0 ? current : undefined,
      }
    } else {
      updated = { ...existing, enabled }
    }

    this.loaded.set(pluginId, updated)
    await this.saveRegistry()
    return updated
  }

  async uninstall(pluginId: string): Promise<void> {
    await this.ensureLoaded()
    const existing = this.loaded.get(pluginId)
    if (!existing) return
    if (existing.bundled) {
      throw new Error(`"${existing.manifest.name}" comes with the app; disable it instead of uninstalling`)
    }
    if ((this.pinnedDirs.get(normalizePath(existing.packageDir)) ?? 0) > 0) {
      throw new Error(`Cannot uninstall "${existing.manifest.name}" while a run is active`)
    }
    this.loaded.delete(pluginId)
    await this.saveRegistry()
    const pluginFolder = path.join(this.rootDir, "packages", pluginId)
    await fs.rm(pluginFolder, { recursive: true, force: true }).catch(() => undefined)
  }

  private async loadRawSettings(pluginId: string): Promise<StoredPluginSettings> {
    const file = this.settingsFile(pluginId)
    if (!(await pathExists(file))) {
      return {
        revision: 1,
        global: {},
        projects: {},
        prompts: { global: {}, projects: {} },
      }
    }
    try {
      const raw = await readJsonFile(file)
      if (!isRecord(raw)) throw new Error("Invalid settings object")
      const global = isRecord(raw.global) ? { ...raw.global } : {}
      const projects: Record<string, Record<string, unknown>> = {}
      if (isRecord(raw.projects)) {
        for (const [k, v] of Object.entries(raw.projects)) {
          if (isRecord(v)) projects[normalizePath(k)] = { ...v }
        }
      }
      const promptsGlobal: Record<string, string> = {}
      const promptsProjects: Record<string, Record<string, string>> = {}
      if (isRecord(raw.prompts)) {
        if (isRecord(raw.prompts.global)) {
          for (const [k, v] of Object.entries(raw.prompts.global)) {
            if (typeof v === "string") promptsGlobal[k] = v
          }
        }
        if (isRecord(raw.prompts.projects)) {
          for (const [pk, pv] of Object.entries(raw.prompts.projects)) {
            if (isRecord(pv)) {
              const map: Record<string, string> = {}
              for (const [k, v] of Object.entries(pv)) {
                if (typeof v === "string") map[k] = v
              }
              promptsProjects[normalizePath(pk)] = map
            }
          }
        }
      }
      return {
        revision: typeof raw.revision === "number" ? raw.revision : 1,
        global,
        projects,
        prompts: { global: promptsGlobal, projects: promptsProjects },
      }
    } catch {
      return {
        revision: 1,
        global: {},
        projects: {},
        prompts: { global: {}, projects: {} },
      }
    }
  }

  async getSettingsSnapshot(
    pluginId: string,
    projectPath?: string,
    runOverrides?: Record<string, unknown>,
  ): Promise<PluginSettingsSnapshot> {
    await this.ensureLoaded()
    const summary = this.loaded.get(pluginId)
    if (!summary) throw new Error(`Plugin "${pluginId}" is not installed`)
    const stored = await this.loadRawSettings(pluginId)
    const defaults = schemaDefaults(summary.manifest, summary.configSchema)
    const normProject = projectPath ? normalizePath(projectPath) : undefined
    const projectValues = normProject ? stored.projects[normProject] ?? {} : {}

    const effective: Record<string, unknown> = {
      ...defaults,
      ...stored.global,
      ...projectValues,
      ...(runOverrides ?? {}),
    }
    for (const secretKey of secretFieldNames(summary.configSchema)) {
      delete effective[secretKey]
    }

    const projectPrompts = normProject ? stored.prompts.projects[normProject] ?? {} : {}
    const effectivePrompts: Record<string, string> = {
      ...summary.defaultPrompts,
      ...stored.prompts.global,
      ...projectPrompts,
    }

    return {
      pluginId,
      revision: stored.revision,
      defaults,
      global: stored.global,
      project: projectValues,
      effective,
      defaultPrompts: summary.defaultPrompts,
      effectivePrompts,
    }
  }

  async saveSettings(options: {
    pluginId: string
    scope: "global" | "project"
    projectPath?: string
    values?: Record<string, unknown>
    prompts?: Record<string, string>
  }): Promise<PluginSettingsSnapshot> {
    await this.ensureLoaded()
    const summary = this.loaded.get(options.pluginId)
    if (!summary) throw new Error(`Plugin "${options.pluginId}" is not installed`)

    const stored = await this.loadRawSettings(options.pluginId)
    const norm = options.projectPath ? normalizePath(options.projectPath) : undefined
    // Without values (a prompt saved on its own), the stored values stay as they are.
    const cleaned: Record<string, unknown> = {
      ...(options.values ?? (options.scope === "project" && norm ? stored.projects[norm] ?? {} : stored.global)),
    }
    for (const secretKey of secretFieldNames(summary.configSchema)) {
      delete cleaned[secretKey]
    }

    if (options.values) {
      const errors = validateSettingsAgainstSchema(cleaned, summary.configSchema)
      if (errors.length > 0) {
        throw new Error(`Invalid settings: ${errors.join("; ")}`)
      }
    }

    stored.revision += 1
    const prompts = options.prompts ? promptOverrides(options.prompts, summary.defaultPrompts) : undefined

    if (options.scope === "project") {
      if (!norm) {
        throw new Error("projectPath is required when saving project-scoped plugin settings")
      }
      stored.projects[norm] = cleaned
      if (prompts) {
        // Drop project prompts equal to the global ones too, so a later global edit still reaches this project.
        stored.prompts.projects[norm] = promptOverrides(prompts, { ...summary.defaultPrompts, ...stored.prompts.global })
      }
    } else {
      stored.global = cleaned
      if (prompts) {
        stored.prompts.global = prompts
      }
    }

    await writeJsonAtomic(this.settingsFile(options.pluginId), stored)
    return this.getSettingsSnapshot(options.pluginId, options.projectPath)
  }

  async readState(pluginId: string, projectPath: string): Promise<Record<string, unknown>> {
    const file = this.stateFile(pluginId, projectPath)
    if (!(await pathExists(file))) return {}
    try {
      const raw = await readJsonFile(file)
      return isRecord(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  async writeState(
    pluginId: string,
    projectPath: string,
    state: Record<string, unknown>,
  ): Promise<void> {
    await writeJsonAtomic(this.stateFile(pluginId, projectPath), state)
  }

  private resolveManagedFileTarget(
    pluginId: string,
    fileId: string,
    projectPath?: string,
  ): { spec: PluginManagedFileSpec; diskPath: string } {
    const summary = this.loaded.get(pluginId)
    if (!summary) throw new Error(`Plugin "${pluginId}" is not installed`)
    const spec = (summary.manifest.managedFiles ?? []).find((f) => f.id === fileId)
    if (!spec) {
      throw new Error(`Plugin "${summary.manifest.name}" does not declare managed file "${fileId}"`)
    }
    const cleanRel = assertSafeManagedFilePath(spec.path, spec.scope, "managedFiles.path")
    if (spec.scope === "project") {
      if (!projectPath || !projectPath.trim()) {
        throw new Error(`Open a wiki project first to view or edit "${spec.title}"`)
      }
      const projRoot = path.resolve(normalizePath(projectPath))
      const resolved = path.resolve(projRoot, cleanRel)
      if (!resolved.startsWith(`${projRoot}${path.sep}`)) {
        throw new Error(`Managed file "${cleanRel}" escapes the wiki project folder`)
      }
      return { spec, diskPath: resolved }
    }
    const pluginFilesRoot = path.resolve(this.rootDir, "files", pluginId)
    const resolved = path.resolve(pluginFilesRoot, cleanRel)
    if (!resolved.startsWith(`${pluginFilesRoot}${path.sep}`)) {
      throw new Error(`Managed file "${cleanRel}" escapes the plugin files folder`)
    }
    return { spec, diskPath: resolved }
  }

  async readManagedFile(
    pluginId: string,
    fileId: string,
    projectPath?: string,
  ): Promise<{
    id: string
    path: string
    scope: "project" | "plugin"
    exists: boolean
    text: string
    defaultText: string
    data: unknown
  }> {
    await this.ensureLoaded()
    const { spec, diskPath } = this.resolveManagedFileTarget(pluginId, fileId, projectPath)
    const defaultText = stringifyCommentedJson(spec.defaultContent, {
      defaultHeader: spec.defaultHeader,
    })
    if (!(await pathExists(diskPath))) {
      return {
        id: spec.id,
        path: spec.path,
        scope: spec.scope,
        exists: false,
        text: defaultText,
        defaultText,
        data: structuredClone(spec.defaultContent),
      }
    }
    const rawText = await fs.readFile(diskPath, "utf8")
    try {
      const ensured = ensureCommentHeaderOnRawJson(rawText, spec.defaultHeader)
      return {
        id: spec.id,
        path: spec.path,
        scope: spec.scope,
        exists: true,
        text: ensured.formattedText,
        defaultText,
        data: ensured.parsed,
      }
    } catch {
      return {
        id: spec.id,
        path: spec.path,
        scope: spec.scope,
        exists: true,
        text: rawText,
        defaultText,
        data: structuredClone(spec.defaultContent),
      }
    }
  }

  async writeManagedFile(options: {
    pluginId: string
    fileId: string
    projectPath?: string
    text?: string
    data?: unknown
  }): Promise<{ id: string; path: string; text: string; data: unknown }> {
    await this.ensureLoaded()
    const { spec, diskPath } = this.resolveManagedFileTarget(
      options.pluginId,
      options.fileId,
      options.projectPath,
    )
    const existingText = (await pathExists(diskPath))
      ? await fs.readFile(diskPath, "utf8").catch(() => null)
      : null

    if (typeof options.text === "string") {
      const { parsed, formattedText } = ensureCommentHeaderOnRawJson(
        options.text,
        spec.defaultHeader,
      )
      await writeTextAtomic(diskPath, formattedText)
      return { id: spec.id, path: spec.path, text: formattedText, data: parsed }
    }

    const nextData = options.data !== undefined ? options.data : spec.defaultContent
    const formattedText = stringifyCommentedJson(nextData, {
      defaultHeader: spec.defaultHeader,
      existingText,
    })
    await writeTextAtomic(diskPath, formattedText)
    return { id: spec.id, path: spec.path, text: formattedText, data: nextData }
  }

  /** Collects schema addenda from enabled plugins for ingest and librarians. */
  async readEnabledSchemaAddenda(): Promise<Array<{ pluginId: string; pluginName: string; content: string }>> {
    await this.ensureLoaded()
    const out: Array<{ pluginId: string; pluginName: string; content: string }> = []
    for (const item of this.list()) {
      if (!item.enabled) continue
      const rel = item.manifest.schemaAddendum ?? "schema-addendum.md"
      const full = path.join(item.packageDir, rel)
      if (await pathExists(full)) {
        const content = (await fs.readFile(full, "utf8")).trim()
        if (content) {
          out.push({
            pluginId: item.manifest.id,
            pluginName: item.manifest.name,
            content,
          })
        }
      }
    }
    return out
  }

  /** Reads a declared custom HTML panel, verifies its path stays inside the package, and wraps it with CSP + bridge. */
  async readPanelSrcDoc(pluginId: string, panelId?: string): Promise<string> {
    await this.ensureLoaded()
    const summary = this.loaded.get(pluginId)
    if (!summary) throw new Error(`Plugin "${pluginId}" is not installed`)
    const panels = summary.manifest.panels ?? []
    const spec = panelId ? panels.find((p) => p.id === panelId) : panels[0]
    if (!spec) {
      throw new Error(`Plugin "${summary.manifest.name}" does not declare a custom panel`)
    }
    const rel = assertSafePackageRelPath(spec.entry, "panel.entry")
    const pkgReal = await fs.realpath(summary.packageDir)
    const entryFull = await fs.realpath(path.join(pkgReal, rel))
    if (!entryFull.startsWith(`${pkgReal}${path.sep}`) && entryFull !== pkgReal) {
      throw new Error("Panel entry escapes the plugin package folder")
    }
    const rawHtml = await fs.readFile(entryFull, "utf8")
    return buildIsolatedPanelSrcDoc(rawHtml)
  }

  async getAutomationTriggers(): Promise<Record<string, ActivityTriggerConfig>> {
    if (!(await pathExists(this.triggersFile))) return {}
    try {
      const raw = await readJsonFile(this.triggersFile)
      if (!isRecord(raw)) return {}
      const out: Record<string, ActivityTriggerConfig> = {}
      for (const [key, val] of Object.entries(raw)) {
        if (!isRecord(val)) continue
        out[key] = normalizeActivityTriggerConfig(val)
      }
      return out
    } catch {
      return {}
    }
  }

  async setAutomationTrigger(
    targetId: string,
    config: ActivityTriggerConfig,
  ): Promise<Record<string, ActivityTriggerConfig>> {
    const current = await this.getAutomationTriggers()
    current[targetId] = normalizeActivityTriggerConfig(config)
    await writeJsonAtomic(this.triggersFile, current)
    return current
  }

  private runtimeStateKey(targetId: string, projectPath: string): string {
    return `${targetId}::${normalizePath(projectPath).toLowerCase()}`
  }

  private async loadAutomationRuntimeStates(): Promise<void> {
    if (!(await pathExists(this.automationStateFile))) return
    try {
      const raw = await readJsonFile(this.automationStateFile)
      if (!isRecord(raw)) return
      this.runtimeStates.clear()
      for (const [key, val] of Object.entries(raw)) {
        this.runtimeStates.set(key, normalizeTriggerRuntimeState(val))
      }
    } catch (err) {
      console.warn("[plugins] failed to read automation-state.json:", err)
    }
  }

  private scheduleRuntimeStatePersist(): void {
    const snapshot: Record<string, ActivityTriggerRuntimeState> = {}
    for (const [k, v] of this.runtimeStates.entries()) {
      snapshot[k] = v
    }
    this.runtimeStateWriteChain = this.runtimeStateWriteChain
      .then(() => writeJsonAtomic(this.automationStateFile, snapshot))
      .catch((err) => {
        console.warn("[plugins] failed to persist automation-state.json:", err)
      })
  }

  async flushAutomationRuntimeStates(): Promise<void> {
    await this.runtimeStateWriteChain
  }

  getAutomationRuntimeStatesForProject(projectPath: string): Record<string, ActivityTriggerRuntimeState> {
    const suffix = `::${normalizePath(projectPath).toLowerCase()}`
    const out: Record<string, ActivityTriggerRuntimeState> = {}
    for (const [key, val] of this.runtimeStates.entries()) {
      if (key.endsWith(suffix)) {
        const targetId = key.slice(0, key.length - suffix.length)
        out[targetId] = val
      }
    }
    return out
  }

  createAutomationStateStore(): AutomationStateStore {
    return {
      get: (targetId, projectPath) =>
        this.runtimeStates.get(this.runtimeStateKey(targetId, projectPath)) ?? emptyTriggerRuntimeState(),
      update: (targetId, projectPath, updater) => {
        const key = this.runtimeStateKey(targetId, projectPath)
        const prev = this.runtimeStates.get(key) ?? emptyTriggerRuntimeState()
        const next = updater(prev)
        this.runtimeStates.set(key, next)
        this.scheduleRuntimeStatePersist()
        return next
      },
    }
  }
}

export type { PluginManifest }
