/**
 * Starts plugin programs as separate processes and talks to them with JSON-RPC over their standard
 * input and output. It runs a plugin's commands, health checks and event checks, and stops a run
 * when the user asks.
 *
 * While a plugin runs, this file answers its calls to the host: reading the wiki, submitting
 * changes and sources, using the AI models and reading credentials. A plugin may only use the
 * services it declared as capabilities in its plugin.json.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process"
import { createHash } from "node:crypto"
import * as path from "node:path"
import type { Readable, Writable } from "node:stream"
import {
  createDirectory,
  fileExists,
  listDirectory,
  readFile,
  readFileAsBase64,
  writeFileBase64,
} from "@/commands/fs"
import { getRecentChanges } from "@/commands/change-records"
import { invoke } from "@/commands/host"
import { submitChangeset } from "@/lib/change-service"
import { parseIndexEntries } from "@/lib/index-entries"
import { registerIndexEntries } from "@/lib/index-entries-service"
import { getRelativePath, normalizePath } from "@/lib/path-utils"
import {
  describeImageWithModelRole,
  generateWithModelRole,
  getWikiPageGraph,
  getWikiReadiness,
  type DataClass,
  type ModelRole,
} from "@/lib/platform-services"
import {
  assertSafeProjectRelPath,
  parseDefaultChangeMode,
  parseReadinessPaths,
  parseSourceBatchOptions,
  parseSourceRecords,
  parseSubmittedChanges,
} from "@/lib/service-requests"
import { getSourceSubmissionStatus, submitSourceBatch } from "@/lib/source-submission"
import {
  listStagingItems,
  readStagingItem,
  writeStagingItem,
} from "@/lib/raw-staging-cache"
import { processAttachment } from "@/lib/attachment-preprocessor"
import {
  triageSourceCandidates,
  type TriageCandidateInput,
} from "@/lib/source-triage"
import { appendToTriageDigest, digestSummary } from "@/lib/triage-digest"
import {
  assertSafePackageRelPath,
  checkNodeVersionRequirement,
  renderPromptTemplate,
  secretFieldNames,
  type InstalledPluginSummary,
  type PluginManifest,
} from "@/lib/plugins/manifest"
import type { EvaluationDecision, WikiDomainEvent } from "@/lib/plugins/automation"
import { ResourceCoordinator } from "@/lib/plugins/resources"
import type { RunRef } from "@/lib/runs"
import { runs } from "@/ports"
import { createLineSplitter } from "@/rpc/lines"
import { isRecord, stringParam } from "@/rpc/params"
import { PROTOCOL_VERSION, RpcError, RpcErrorCode, RpcPeer } from "@/rpc/peer"
import type { FileNode } from "@/types/wiki"
import type { PluginRegistry } from "./plugin-registry"

const DEFAULT_GRACE_PERIOD_MS = 5_000
const INIT_TIMEOUT_MS = 30_000

export interface PluginRunOptions {
  pluginId: string
  projectPath: string
  command?: string
  trigger?: string
  dryRun?: boolean
  checkHealthFirst?: boolean
  idempotencyKey?: string
  input?: Record<string, unknown>
  overrides?: Record<string, unknown>
  gracePeriodMs?: number
  /** The interrupted run this run starts again. */
  resumedFrom?: string
}

export interface PluginRunResult {
  runId: string
  state: "done" | "stopped" | "skipped"
  summary?: string
  stats?: Record<string, number>
  needsAttention?: string
}

export interface PluginHealthResult {
  healthy: boolean
  reason?: string
}

export interface HostBridge {
  assignJob(runId: string, pid: number): Promise<void>
  releaseJob(runId: string, terminate: boolean): Promise<void>
  getCredential(pluginId: string, key: string): Promise<string | null>
}

interface FinishPayload {
  summary?: string
  stats?: Record<string, number>
  needsAttention?: string
  error?: string
}

/** Returns the first 32 hex characters of the text's SHA-256 hash, used as the version of a page. */
function versionOfText(content: string): string {
  return createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex").slice(0, 32)
}

/**
 * Builds the environment variables for a plugin process: only the system basics, so the app's
 * own variables and secrets are not passed on. Python is set to UTF-8 and to ignore user packages.
 */
function minimalChildEnv(): NodeJS.ProcessEnv {
  const keys = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
  ]
  const env: NodeJS.ProcessEnv = {
    PYTHONIOENCODING: "utf-8",
    PYTHONNOUSERSITE: "1",
  }
  for (const key of keys) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

/**
 * Works out which program to start for a plugin, with which arguments and in which folder.
 * Node plugins run on the app's own Node after a version check; others run their declared program.
 */
function resolveSpawnSpec(summary: InstalledPluginSummary): {
  executable: string
  args: string[]
  cwd: string
} {
  const { manifest, packageDir } = summary
  const cwd = path.resolve(packageDir, manifest.runtime.workingDirectory)
  if (manifest.runtime.kind === "node") {
    const nodeCheck = checkNodeVersionRequirement(manifest.runtime.nodeVersion, process.versions.node)
    if (!nodeCheck.ok) {
      throw new Error(nodeCheck.reason)
    }
    if (!manifest.runtime.entry) {
      throw new Error(`Plugin "${manifest.id}" has no entry file`)
    }
    const entryFull = path.resolve(cwd, manifest.runtime.entry)
    return {
      executable: process.execPath,
      args: ["--disable-warning=ExperimentalWarning", ...manifest.runtime.args, entryFull],
      cwd,
    }
  }
  const rawExe = manifest.runtime.executable ?? manifest.runtime.kind
  const executable = rawExe.includes("/") || rawExe.includes("\\")
    ? path.resolve(cwd, assertSafePackageRelPath(rawExe, "runtime.executable"))
    : rawExe
  return {
    executable,
    args: [...manifest.runtime.args],
    cwd,
  }
}

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".svg",
])
const MAX_MEDIA_BASE64_CHARS = 14_000_000

/**
 * Places a plugin's media path under wiki/media and returns it. Throws for paths that could
 * leave that folder, hidden names, and file types other than images.
 */
function assertSafeMediaRelPath(relPath: string): string {
  let norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim()
  if (!norm.startsWith("wiki/media/")) {
    norm = `wiki/media/${norm}`
  }
  if (
    /^[a-zA-Z]:/.test(norm) ||
    norm.split("/").some((p) => p === ".." || p === "" || p.startsWith("."))
  ) {
    throw new Error(`Unsafe media path "${relPath}"`)
  }
  const ext = path.posix.extname(norm).toLowerCase()
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported media file extension "${ext}"`)
  }
  return norm
}

/** Returns the sorted paths of all Markdown files in a file tree, including those in subfolders. */
function flattenMarkdown(nodes: readonly FileNode[]): string[] {
  const out: string[] = []
  const walk = (items: readonly FileNode[]) => {
    for (const item of items) {
      if (item.is_dir) {
        if (item.children) walk(item.children)
      } else if (item.path.toLowerCase().endsWith(".md")) {
        out.push(normalizePath(item.path))
      }
    }
  }
  walk(nodes)
  return out.sort()
}

/** Tells whether the plugin declared at least one of the given capabilities in its plugin.json. */
function hasCapability(manifest: PluginManifest, ...allowed: string[]): boolean {
  if (manifest.capabilities.length === 0) return false
  return allowed.some((cap) => manifest.capabilities.includes(cap))
}

/** Throws an error back to the plugin when it calls a host service it did not declare as a capability. */
function requireCapability(manifest: PluginManifest, ...allowed: string[]): void {
  if (!hasCapability(manifest, ...allowed)) {
    throw new RpcError(
      RpcErrorCode.ApplicationError,
      `Plugin "${manifest.id}" did not declare capability ${allowed.join(" or ")} in plugin.json`,
    )
  }
}

/** Keeps only the finite numbers from a plugin's run statistics; returns undefined when none are left. */
function parseStats(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Reads the page and source links a plugin reported for its run, skipping entries without a path. */
function parseRefs(raw: unknown): RunRef[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const refs: RunRef[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== "string") continue
    const kind: "page" | "source" = item.kind === "source" ? "source" : "page"
    refs.push({
      kind,
      path: item.path,
      label: typeof item.label === "string" ? item.label : undefined,
    })
  }
  return refs.length > 0 ? refs : undefined
}

/** Starts the plugin process without a shell or window, with piped input and output and the minimal environment. */
function spawnChild(spec: {
  executable: string
  args: string[]
  cwd: string
}): ChildProcessByStdio<Writable, Readable, Readable> {
  return spawn(spec.executable, spec.args, {
    cwd: spec.cwd,
    env: minimalChildEnv(),
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
}

export class PluginRunner {
  private readonly registry: PluginRegistry
  private readonly hostBridge: HostBridge
  private readonly coordinator = new ResourceCoordinator()

  constructor(registry: PluginRegistry, hostBridge: HostBridge) {
    this.registry = registry
    this.hostBridge = hostBridge
  }

  async checkHealth(pluginId: string, projectPath: string): Promise<PluginHealthResult> {
    await this.registry.ensureLoaded()
    const summary = this.registry.get(pluginId)
    if (!summary) throw new Error(`Plugin "${pluginId}" is not installed`)
    if (!summary.manifest.healthCheck) {
      return { healthy: true }
    }

    const spec = resolveSpawnSpec(summary)
    const runId = `health_${pluginId}_${Date.now()}`
    const unpin = this.registry.pinPackageDir(summary.packageDir)
    const child = spawnChild(spec)

    try {
      if (child.pid) {
        await this.hostBridge.assignJob(runId, child.pid).catch(() => undefined)
      }
      const peer = new RpcPeer({
        send: (line) => {
          child.stdin.write(`${line}\n`)
        },
      })
      const splitter = createLineSplitter((line) => peer.receive(line))
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => splitter(chunk))

      const spawnErr = new Promise<never>((_, reject) => {
        child.once("error", (err) => reject(new Error(`Could not start "${spec.executable}": ${err.message}`)))
      })

      await Promise.race([
        peer.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          runId,
          pluginId,
          projectPath: normalizePath(projectPath),
          capabilities: [],
          mode: "health",
        }, { timeoutMs: 15_000 }),
        spawnErr,
      ])

      const res = await Promise.race([
        peer.request<unknown>("health.check", { projectPath: normalizePath(projectPath) }, { timeoutMs: 15_000 }),
        spawnErr,
      ])
      peer.notify("shutdown", {})
      child.stdin.end()

      if (isRecord(res) && res.healthy === false) {
        return {
          healthy: false,
          reason: typeof res.reason === "string" ? res.reason : "Plugin reported unhealthy",
        }
      }
      return { healthy: true }
    } finally {
      await this.hostBridge.releaseJob(runId, true).catch(() => undefined)
      child.kill()
      unpin()
    }
  }

  async evaluateEvents(
    pluginId: string,
    projectPath: string,
    events: readonly WikiDomainEvent[],
    paths: readonly string[],
  ): Promise<EvaluationDecision> {
    await this.registry.ensureLoaded()
    const normProject = normalizePath(projectPath)
    const summary = this.registry.get(pluginId)
    if (!summary || !this.registry.isEnabledForProject(pluginId, normProject)) {
      return { action: "ignore" }
    }
    const state = await this.registry.readState(pluginId, normProject)
    const spec = resolveSpawnSpec(summary)
    const evalId = `eval_${pluginId}_${Date.now()}`
    const unpin = this.registry.pinPackageDir(summary.packageDir)
    const child = spawnChild(spec)

    try {
      if (child.pid) {
        await this.hostBridge.assignJob(evalId, child.pid).catch(() => undefined)
      }
      const peer = new RpcPeer({
        send: (line) => {
          if (!child.stdin.destroyed) child.stdin.write(`${line}\n`)
        },
      })
      const splitter = createLineSplitter((line) => peer.receive(line))
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => splitter(chunk))

      const spawnErr = new Promise<never>((_, reject) => {
        child.once("error", (err) => reject(new Error(`Could not start "${spec.executable}": ${err.message}`)))
      })

      await Promise.race([
        peer.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          runId: evalId,
          pluginId,
          projectPath: normProject,
          capabilities: ["state.read"],
          mode: "evaluate",
        }, { timeoutMs: 15_000 }),
        spawnErr,
      ])

      const res = await Promise.race([
        peer.request<unknown>(
          "events.evaluate",
          { projectPath: normProject, events, paths, state },
          { timeoutMs: 15_000 },
        ),
        spawnErr,
      ])
      peer.notify("shutdown", {})
      child.stdin.end()

      if (isRecord(res)) {
        if (res.action === "ignore") return { action: "ignore" }
        if (res.action === "defer") {
          const delayMs = typeof res.delayMs === "number" ? res.delayMs : 5_000
          return { action: "defer", delayMs }
        }
        if (res.action === "run") {
          return {
            action: "run",
            input: isRecord(res.input) ? res.input : undefined,
          }
        }
      }
      return { action: "run" }
    } finally {
      await this.hostBridge.releaseJob(evalId, true).catch(() => undefined)
      child.kill()
      unpin()
    }
  }

  run(options: PluginRunOptions): Promise<PluginRunResult> {
    return this.coordinator.runOnceByKey(options.idempotencyKey, () => this.executeRun(options))
  }

  private async executeRun(options: PluginRunOptions): Promise<PluginRunResult> {
    await this.registry.ensureLoaded()
    const summary = this.registry.get(options.pluginId)
    if (!summary) throw new Error(`Plugin "${options.pluginId}" is not installed`)
    const projectPath = normalizePath(options.projectPath)
    if (!summary.enabled) throw new Error(`Plugin "${summary.manifest.name}" is disabled`)
    if (!this.registry.isEnabledForProject(options.pluginId, projectPath)) {
      throw new Error(`Plugin "${summary.manifest.name}" is disabled for this project`)
    }
    const commandId = options.command ?? summary.manifest.commands[0]?.id ?? "run"
    const cmdSpec = summary.manifest.commands.find((c) => c.id === commandId)
    if (!cmdSpec) {
      throw new Error(`Plugin "${summary.manifest.name}" has no command "${commandId}"`)
    }
    const dryRun = options.dryRun === true || cmdSpec.preview
    const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS

    const abortController = new AbortController()
    const run = runs().start({
      activity: `plugin:${summary.manifest.id}`,
      projectPath,
      trigger: options.trigger ?? (dryRun ? "preview" : "manual"),
      step: "Starting",
      // Overrides are not saved: they can hold settings the user only meant for this one run.
      resume:
        cmdSpec.resumable && !dryRun && !options.overrides
          ? {
              pluginId: summary.manifest.id,
              command: commandId,
              input: options.input,
              idempotencyKey: options.idempotencyKey,
            }
          : undefined,
      resumedFrom: options.resumedFrom,
    })

    let stopRequested = false
    let triggerCancelOnChild: (() => void) | null = null
    if (cmdSpec.supportsCancel) {
      runs().onStop(run, () => {
        if (stopRequested) return
        stopRequested = true
        abortController.abort()
        runs().update(run, { step: "Stopping..." })
        triggerCancelOnChild?.()
      })
    }

    const unpin = this.registry.pinPackageDir(summary.packageDir)
    let releaseResources: (() => void) | null = null

    try {
      const resourceNames = summary.manifest.resources.map((r) =>
        r.replace(/\{\{\s*project\s*\}\}/g, projectPath),
      )
      releaseResources = await this.coordinator.acquire({
        runId: run,
        holderLabel: summary.manifest.name,
        resources: resourceNames,
        signal: abortController.signal,
        onWaiting: (res, heldBy) => {
          runs().update(run, { step: `Waiting for ${res} (in use by ${heldBy.holderLabel})` })
        },
      })

      if (summary.manifest.healthCheck && options.checkHealthFirst) {
        runs().update(run, { step: "Checking health" })
        const health = await this.checkHealth(summary.manifest.id, projectPath)
        if (!health.healthy) {
          const msg = `Skipped: ${health.reason ?? "health check did not pass"}`
          runs().log(run, msg, { level: "warn" })
          runs().finish(run, { state: "stopped", step: msg })
          return { runId: run, state: "skipped", summary: msg }
        }
      }

      const settingsSnap = await this.registry.getSettingsSnapshot(
        summary.manifest.id,
        projectPath,
        options.overrides,
      )
      const projectName = projectPath.split("/").pop() ?? projectPath
      const today = new Date().toISOString().slice(0, 10)
      const renderedPrompts: Record<string, string> = {}
      for (const [k, tmpl] of Object.entries(settingsSnap.effectivePrompts)) {
        renderedPrompts[k] = renderPromptTemplate(tmpl, {
          project: projectName,
          projectPath,
          today,
          language: "en",
        })
      }

      const credentials: Record<string, string> = {}
      for (const key of secretFieldNames(summary.configSchema)) {
        const val = await this.hostBridge.getCredential(summary.manifest.id, key)
        if (val !== null && val !== "") {
          credentials[key] = val
        }
      }

      const spec = resolveSpawnSpec(summary)
      const child = spawnChild(spec)
      if (child.pid) {
        await this.hostBridge.assignJob(run, child.pid).catch((err: unknown) => {
          console.warn("[plugins] could not assign Job Object:", err)
        })
      }

      let finishedPayload: FinishPayload | null = null
      const finishDeferred: { resolve: (payload: FinishPayload) => void } = {
        resolve: () => {},
      }
      const finishPromise = new Promise<FinishPayload>((resolve) => {
        finishDeferred.resolve = resolve
      })

      let pagesChanged = 0
      let previewedChanges = 0

      const peer = new RpcPeer({
        send: (line) => {
          if (!child.stdin.destroyed) {
            child.stdin.write(`${line}\n`)
          }
        },
        onProtocolError: (msg) => {
          runs().log(run, `Protocol warning: ${msg}`, { level: "warn" })
        },
      })

      const registerServices = () => {
        peer.onNotification("run.progress", (params) => {
          if (!isRecord(params)) return
          const step = typeof params.message === "string"
            ? params.message
            : typeof params.step === "string"
              ? params.step
              : undefined
          const done = typeof params.completed === "number"
            ? params.completed
            : typeof params.done === "number"
              ? params.done
              : undefined
          const total = typeof params.total === "number" ? params.total : undefined
          const stats = parseStats(params.metrics ?? params.stats)
          runs().update(run, {
            ...(step !== undefined ? { step } : {}),
            ...(done !== undefined ? { progress: { done, total } } : {}),
            ...(stats ? { stats } : {}),
          })
        })

        peer.onNotification("run.log", (params) => {
          if (!isRecord(params) || typeof params.text !== "string") return
          const level = params.level === "warn" || params.level === "error" ? params.level : "info"
          runs().log(run, params.text, { level, refs: parseRefs(params.refs) })
        })

        peer.onNotification("run.heartbeat", () => {
          // Heartbeat keeps long runs observable without changing state.
        })

        peer.handle("wiki.list", async () => {
          requireCapability(summary.manifest, "wiki.read", "wiki.list")
          const nodes = await listDirectory(`${projectPath}/wiki`, { includeHidden: false, maxDepth: 6 }).catch(() => [])
          const paths = flattenMarkdown(nodes).map((full) => getRelativePath(full, projectPath))
          return { paths }
        })

        peer.handle("wiki.read", async (params) => {
          requireCapability(summary.manifest, "wiki.read")
          const rel = assertSafeProjectRelPath(stringParam(params, "path"))
            const fullPath = `${projectPath}/${rel}`
            const content = await readFile(fullPath)
            const recent = await getRecentChanges(projectPath, fullPath, `plugin:${summary.manifest.id}`)
              .catch(() => ({ records: [], note: "" }))
            return { path: rel, content, version: versionOfText(content), recentChanges: recent.records }
        })

        peer.handle("wiki.search", async (params) => {
          requireCapability(summary.manifest, "wiki.search")
          const query = stringParam(params, "query")
          const p = isRecord(params) ? params : {}
          const topK = typeof p.topK === "number" ? p.topK : 20
          const includeContent = p.includeContent === true
          const searchOptions = {
            method: typeof p.method === "string" ? p.method : undefined,
            types: Array.isArray(p.types) ? p.types.filter((x): x is string => typeof x === "string") : [],
            folders: Array.isArray(p.folders) ? p.folders.filter((x): x is string => typeof x === "string") : [],
            dateFrom: typeof p.dateFrom === "string" ? p.dateFrom : undefined,
            dateTo: typeof p.dateTo === "string" ? p.dateTo : undefined,
          }
          return invoke("search_project", {
            projectPath,
            query,
            topK,
            includeContent,
            options: searchOptions,
          })
        })

        peer.handle("wiki.graph", async (params) => {
          requireCapability(summary.manifest, "wiki.graph", "wiki.read")
          const rel = assertSafeProjectRelPath(stringParam(params, "path"))
          return getWikiPageGraph(projectPath, rel)
        })

        peer.handle("wiki.readiness", async (params) => {
          requireCapability(summary.manifest, "wiki.readiness", "wiki.read")
          return getWikiReadiness(projectPath, parseReadinessPaths(isRecord(params) ? params.paths : undefined))
        })

        peer.handle("models.generate", async (params) => {
          requireCapability(summary.manifest, "models.generate")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          const userPrompt = stringParam(params, "userPrompt")
          const role: ModelRole =
            p.role === "medium" || p.role === "heavy" || p.role === "vision" ? p.role : "light"
          const dataClass: DataClass =
            p.dataClass === "restricted" || p.dataClass === "public" ? p.dataClass : "internal"
          return generateWithModelRole({
            projectPath,
            role,
            systemPrompt: typeof p.systemPrompt === "string" ? p.systemPrompt : undefined,
            userPrompt,
            dataClass,
            maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
            signal: abortController.signal,
          })
        })

        peer.handle("models.describeImage", async (params) => {
          requireCapability(summary.manifest, "models.generate", "models.describeImage")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          const imageBase64 = stringParam(params, "imageBase64")
          const dataClass: DataClass =
            p.dataClass === "restricted" || p.dataClass === "public" ? p.dataClass : "internal"
          return describeImageWithModelRole({
            projectPath,
            imageBase64,
            mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
            prompt: typeof p.prompt === "string" ? p.prompt : undefined,
            dataClass,
            maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
            signal: abortController.signal,
          })
        })

        peer.handle("state.read", async () => {
          requireCapability(summary.manifest, "state.read")
          const state = await this.registry.readState(summary.manifest.id, projectPath)
          return { state }
        })

        peer.handle("state.write", async (params) => {
          requireCapability(summary.manifest, "state.write", "state.checkpoint")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const state = isRecord(params) && isRecord(params.state) ? params.state : {}
          if (!dryRun) {
            await this.registry.writeState(summary.manifest.id, projectPath, state)
          }
          return { ok: true, dryRun }
        })

        peer.handle("changes.submit", async (params) => {
          requireCapability(summary.manifest, "changes.submit", "changes.propose")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping; new changes are rejected")
          }
          const hasOnlyPropose =
            !hasCapability(summary.manifest, "changes.submit") &&
            hasCapability(summary.manifest, "changes.propose")
          const p = isRecord(params) ? params : {}
          const defaultMode = parseDefaultChangeMode(p.defaultMode, hasOnlyPropose)
          const parsedChanges = parseSubmittedChanges(p.changes, hasOnlyPropose)

          const results = await submitChangeset({
            projectPath,
            author: `plugin:${summary.manifest.id}`,
            runId: run,
            dryRun,
            defaultMode,
            changes: parsedChanges,
          })

          for (const rec of results) {
            if (rec.outcome === "preview") {
              previewedChanges += 1
              runs().log(run, `Preview: would change ${rec.path}`, {
                refs: [{ kind: "page", path: rec.path }],
              })
            } else if (rec.outcome === "written") {
              pagesChanged += 1
              runs().log(run, `Updated ${rec.path}`, {
                refs: [{ kind: "page", path: rec.path }],
              })
            } else if (rec.outcome === "proposed" || rec.outcome === "discussion") {
              runs().log(run, `${rec.outcome === "discussion" ? "Discussion" : "Proposal"} queued for ${rec.path}`, {
                refs: [{ kind: "page", path: rec.path }],
              })
            }
          }
          return { results }
        })

        peer.handle("sources.submit", async (params) => {
          requireCapability(summary.manifest, "sources.submit")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          const records = parseSourceRecords(p.records)
          if (dryRun) {
            previewedChanges += records.length
            return {
              receipts: records.map((r) => ({ id: r.id, path: r.relativePath ?? r.id, status: "unchanged" })),
              deletedPaths: [],
              heldDeletions: [],
              warnings: [],
            }
          }
          return submitSourceBatch({
            projectPath,
            importerId: summary.manifest.id,
            runId: run,
            records,
            ...parseSourceBatchOptions(p),
          })
        })

        peer.handle("sources.triage", async (params) => {
          requireCapability(summary.manifest, "sources.submit", "models.generate")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          if (!Array.isArray(p.candidates)) {
            throw new RpcError(RpcErrorCode.InvalidRequest, 'sources.triage requires a "candidates" array')
          }
          const candidates: TriageCandidateInput[] = p.candidates
            .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string")
            .map((item) => ({
              id: item.id as string,
              title: typeof item.title === "string" ? item.title : (item.id as string),
              content: typeof item.content === "string" ? item.content : "",
              triageText: typeof item.triageText === "string" ? item.triageText : undefined,
              date: typeof item.date === "string" ? item.date : undefined,
              relativePath: typeof item.relativePath === "string" ? item.relativePath : undefined,
              dataClass:
                item.dataClass === "public" || item.dataClass === "internal" || item.dataClass === "restricted"
                  ? item.dataClass
                  : undefined,
              tags: Array.isArray(item.tags) ? item.tags.filter((x): x is string => typeof x === "string") : undefined,
              people: Array.isArray(item.people) ? item.people.filter((x): x is string => typeof x === "string") : undefined,
              projects: Array.isArray(item.projects) ? item.projects.filter((x): x is string => typeof x === "string") : undefined,
              messageCount: typeof item.messageCount === "number" ? item.messageCount : undefined,
              attachmentCount: typeof item.attachmentCount === "number" ? item.attachmentCount : undefined,
              attachmentNames: Array.isArray(item.attachmentNames)
                ? item.attachmentNames.filter((x): x is string => typeof x === "string")
                : undefined,
              recipientCount: typeof item.recipientCount === "number" ? item.recipientCount : undefined,
              group: typeof item.group === "string" && item.group.trim() ? item.group : undefined,
              facts: Array.isArray(item.facts) ? item.facts.filter((x): x is string => typeof x === "string") : undefined,
              digestLine: typeof item.digestLine === "string" && item.digestLine.trim() ? item.digestLine.trim() : undefined,
              headers: isRecord(item.headers)
                ? Object.fromEntries(
                    Object.entries(item.headers).filter((e): e is [string, string] => typeof e[1] === "string"),
                  )
                : undefined,
              useAi: typeof item.useAi === "boolean" ? item.useAi : undefined,
            }))
          // The connector names one of its own prompts; the user may have edited it in Settings.
          const promptId = typeof p.promptId === "string" ? p.promptId : undefined
          if (promptId !== undefined && renderedPrompts[promptId] === undefined) {
            throw new RpcError(RpcErrorCode.InvalidRequest, `sources.triage: unknown prompt "${promptId}"`)
          }
          // The role comes from the call, or else from the connector's "AI model role" setting.
          const roleRaw = p.role ?? settingsSnap.effective.modelRole
          const decisions = await triageSourceCandidates(projectPath, summary.manifest.id, candidates, {
            useAi: p.useAi === true,
            systemPrompt: promptId !== undefined ? renderedPrompts[promptId] : undefined,
            instructions: typeof p.instructions === "string" ? p.instructions : undefined,
            mode: p.mode === "scope-only" ? "scope-only" : "value",
            role: roleRaw === "medium" || roleRaw === "heavy" ? roleRaw : "light",
            onModelFailure: p.onModelFailure === "leave-out" ? "leave-out" : "keep",
            // A preview decides as usual but saves nothing, and Stop ends the model calls.
            persist: !dryRun,
            signal: abortController.signal,
          })
          if (!dryRun) {
            const byId = new Map(candidates.map((c) => [c.id, c]))
            await appendToTriageDigest(
              projectPath,
              summary.manifest.id,
              decisions
                .filter((d) => d.action === "low")
                .map((d) => {
                  const c = byId.get(d.id)
                  return {
                    id: d.id,
                    title: c?.title ?? d.id,
                    date: c?.date,
                    dataClass: c?.dataClass,
                    summary: digestSummary(d.verdict.knowledge, d.redactedContent, c?.digestLine),
                  }
                }),
            )
          }
          return { decisions }
        })

        peer.handle("staging.read", async (params) => {
          requireCapability(summary.manifest, "state.read", "staging.read")
          const id = stringParam(params, "id")
          return { item: await readStagingItem(projectPath, summary.manifest.id, id) }
        })

        peer.handle("staging.write", async (params) => {
          requireCapability(summary.manifest, "state.write", "state.checkpoint", "staging.write")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          const id = stringParam(params, "id")
          if (dryRun) {
            return {
              item: {
                id,
                pluginId: summary.manifest.id,
                updatedAt: new Date().toISOString(),
                data: p.data ?? {},
              },
              dryRun: true,
            }
          }
          const item = await writeStagingItem(projectPath, summary.manifest.id, {
            id,
            messageCount: typeof p.messageCount === "number" ? p.messageCount : undefined,
            attachmentCount: typeof p.attachmentCount === "number" ? p.attachmentCount : undefined,
            latestIso: typeof p.latestIso === "string" ? p.latestIso : undefined,
            data: p.data ?? {},
          })
          return { item }
        })

        peer.handle("staging.list", async () => {
          requireCapability(summary.manifest, "state.read", "staging.read")
          return { items: await listStagingItems(projectPath, summary.manifest.id) }
        })

        peer.handle("attachments.process", async (params) => {
          requireCapability(summary.manifest, "sources.submit", "models.generate")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const p = isRecord(params) ? params : {}
          const name = stringParam(params, "name")
          const dc: DataClass =
            p.dataClass === "public" || p.dataClass === "restricted" ? p.dataClass : "internal"
          return processAttachment(projectPath, {
            name,
            mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
            base64: typeof p.base64 === "string" ? p.base64 : undefined,
            textContent: typeof p.textContent === "string" ? p.textContent : undefined,
            sizeBytes: typeof p.sizeBytes === "number" ? p.sizeBytes : undefined,
            dataClass: dc,
          })
        })

        peer.handle("sources.status", async (params) => {
          requireCapability(summary.manifest, "sources.submit", "sources.status", "wiki.read")
          return getSourceSubmissionStatus({
            projectPath,
            pathOrId: stringParam(params, "path"),
            importerId: summary.manifest.id,
          })
        })

        peer.handle("files.read", async (params) => {
          requireCapability(summary.manifest, "files.read", "state.read")
          const fileId = stringParam(params, "id")
          return this.registry.readManagedFile(summary.manifest.id, fileId, projectPath)
        })

        peer.handle("files.write", async (params) => {
          requireCapability(summary.manifest, "files.write", "state.write", "state.checkpoint")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const fileId = stringParam(params, "id")
          const p = isRecord(params) ? params : {}
          if (dryRun) {
            const cur = await this.registry.readManagedFile(summary.manifest.id, fileId, projectPath)
            return { id: cur.id, path: cur.path, text: cur.text, data: p.data ?? cur.data, dryRun: true }
          }
          return this.registry.writeManagedFile({
            pluginId: summary.manifest.id,
            fileId,
            projectPath,
            text: typeof p.text === "string" ? p.text : undefined,
            data: p.data,
          })
        })

        peer.handle("index.register", async (params) => {
          requireCapability(summary.manifest, "index.register")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const entries = parseIndexEntries(isRecord(params) ? params.entries : undefined)
          if (dryRun) return { pagesWritten: 0, dryRun: true }
          const pagesWritten = await registerIndexEntries({
            projectPath,
            owner: `plugin:${summary.manifest.id}`,
            entries,
            run,
          })
          return { pagesWritten }
        })

        peer.handle("wiki.writeMedia", async (params) => {
          requireCapability(summary.manifest, "wiki.writeMedia", "changes.submit")
          if (stopRequested) {
            throw new RpcError(RpcErrorCode.RequestCancelled, "Run is stopping")
          }
          const rel = assertSafeMediaRelPath(stringParam(params, "path"))
          const rawBase64 = stringParam(params, "base64")
          const cleanBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "")
          if (!cleanBase64 || cleanBase64.length > MAX_MEDIA_BASE64_CHARS) {
            throw new RpcError(RpcErrorCode.InvalidRequest, "Media base64 payload is empty or exceeds 10 MB")
          }
          if (dryRun) {
            previewedChanges += 1
            return { path: rel, written: false, dryRun: true }
          }
          const full = `${projectPath}/${rel}`
          if (await fileExists(full).catch(() => false)) {
            const existing = await readFileAsBase64(full).catch(() => null)
            if (existing && existing.base64.replace(/\s+/g, "") === cleanBase64) {
              return { path: rel, written: false, unchanged: true }
            }
          }
          const dir = full.slice(0, full.lastIndexOf("/"))
          await createDirectory(dir)
          await writeFileBase64(full, cleanBase64)
          return { path: rel, written: true }
        })

        peer.handle("run.finish", (params) => {
          const payload: FinishPayload = {
            summary: isRecord(params) && typeof params.summary === "string" ? params.summary : undefined,
            stats: isRecord(params) ? parseStats(params.stats) : undefined,
            needsAttention: isRecord(params) && typeof params.needsAttention === "string" ? params.needsAttention : undefined,
            error: isRecord(params) && typeof params.error === "string" ? params.error : undefined,
          }
          finishedPayload = payload
          finishDeferred.resolve(payload)
          return { ok: true }
        })
      }

      registerServices()

      const stdoutSplitter = createLineSplitter((line) => peer.receive(line), {
        onOversize: (len) => runs().log(run, `Dropped oversized message (${len} chars)`, { level: "error" }),
      })
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => stdoutSplitter(chunk))

      let lastStderrLine = ""
      const stderrSplitter = createLineSplitter((line) => {
        const trimmed = line.trim()
        if (trimmed) {
          lastStderrLine = trimmed
          runs().log(run, trimmed)
        }
      })
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk: string) => stderrSplitter(chunk))

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", (err) => reject(new Error(`Could not start "${spec.executable}": ${err.message}`)))
        child.once("close", (code, sig) => {
          peer.close("plugin process exited")
          resolve({ code, signal: sig })
        })
      })

      let killTimer: ReturnType<typeof setTimeout> | undefined
      triggerCancelOnChild = () => {
        peer.notify("run.cancel", { runId: run })
        killTimer = setTimeout(() => {
          this.hostBridge.releaseJob(run, true).catch(() => undefined)
          child.kill("SIGKILL")
        }, gracePeriodMs)
      }
      if (stopRequested) {
        triggerCancelOnChild()
      }

      try {
        await Promise.race([
          peer.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            runId: run,
            pluginId: summary.manifest.id,
            projectPath,
            capabilities: summary.manifest.capabilities,
          }, { timeoutMs: INIT_TIMEOUT_MS }),
          exitPromise.then(({ code }) => {
            throw new Error(`Plugin exited during initialization (code ${String(code)})`)
          }),
        ])

        runs().update(run, { step: dryRun ? `Previewing: ${cmdSpec.title}` : cmdSpec.title })

        const startResult = await Promise.race([
          peer.request<unknown>("run.start", {
            runId: run,
            command: commandId,
            dryRun,
            projectPath,
            configurationRevision: settingsSnap.revision,
            configuration: settingsSnap.effective,
            prompts: renderedPrompts,
            credentials,
            input: options.input ?? {},
            trigger: options.trigger ?? (dryRun ? "preview" : "manual"),
          }),
          exitPromise.then(({ code }) => {
            if (finishedPayload) return { accepted: true }
            throw new Error(`Plugin exited before finishing (code ${String(code)})`)
          }),
        ])

        if (!finishedPayload && isRecord(startResult) && startResult.completed === true) {
          finishedPayload = {
            summary: typeof startResult.summary === "string" ? startResult.summary : undefined,
            stats: parseStats(startResult.stats),
          }
          finishDeferred.resolve(finishedPayload)
        }

        if (!finishedPayload) {
          await Promise.race([
            finishPromise,
            exitPromise.then(({ code }) => {
              if (stopRequested) return { summary: "Stopped" }
              if (finishedPayload) return finishedPayload
              const detail = lastStderrLine
                ? `${lastStderrLine} (exit code ${String(code)})`
                : `Plugin exited without calling run.finish (code ${String(code)})`
              throw new Error(detail)
            }),
          ])
        }

        peer.notify("shutdown", {})
        if (!child.stdin.destroyed) child.stdin.end()

        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ])
      } finally {
        if (killTimer) clearTimeout(killTimer)
        await this.hostBridge.releaseJob(run, stopRequested).catch(() => undefined)
        child.kill()
      }

      if (stopRequested) {
        runs().finish(run, { state: "stopped", step: "Stopped" })
        return { runId: run, state: "stopped", summary: "Stopped" }
      }

      const finalPayload: FinishPayload = finishedPayload ?? {}
      if (finalPayload.error) {
        runs().log(run, finalPayload.error, { level: "error" })
        runs().finish(run, {
          state: "failed",
          step: finalPayload.summary ?? "Plugin run failed",
          error: finalPayload.error,
        })
        throw new Error(finalPayload.error)
      }
      const mergedStats: Record<string, number> = {
        ...(dryRun ? { previewed: previewedChanges } : { pagesChanged }),
        ...(finalPayload.stats ?? {}),
      }
      const step = finalPayload.summary
        ?? (dryRun
          ? `Preview finished (${previewedChanges} proposed change(s))`
          : `Finished (${pagesChanged} page(s) updated)`)

      if (finalPayload.needsAttention) {
        runs().log(run, finalPayload.needsAttention, { level: "warn" })
      }
      runs().update(run, {
        stats: mergedStats,
        ...(finalPayload.needsAttention !== undefined ? { needsAttention: finalPayload.needsAttention } : {}),
      })
      runs().finish(run, {
        state: "done",
        step,
      })
      return {
        runId: run,
        state: "done",
        summary: step,
        stats: mergedStats,
        ...(finalPayload.needsAttention !== undefined ? { needsAttention: finalPayload.needsAttention } : {}),
      }
    } catch (err) {
      if (stopRequested || abortController.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        runs().finish(run, { state: "stopped", step: "Stopped" })
        return { runId: run, state: "stopped", summary: "Stopped" }
      }
      const message = err instanceof Error ? err.message : String(err)
      runs().log(run, message, { level: "error" })
      runs().finish(run, { state: "failed", step: "Plugin run failed", error: message })
      throw err
    } finally {
      releaseResources?.()
      unpin()
    }
  }
}
