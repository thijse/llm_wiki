/**
 * TypeScript SDK for LLM Wiki Node plugins (`@llm-wiki/plugin-sdk`).
 * Each Node plugin bundles its own copy of this SDK so plugins never share runtime dependencies.
 * Pure text helpers run locally; shared state and wiki reads/writes go over JSON-RPC 2.0 to the host.
 */
import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  ensureCommentHeaderOnRawJson,
  extractJsonComments,
  formatCommentBlock,
  parseCommentedJson,
  stringifyCommentedJson,
  stripJsonComments,
  type CommentedJsonFormatOptions,
  type ExtractedJsonComments,
} from "@/lib/commented-json"
import { parseFrontmatter } from "@/lib/frontmatter"
import {
  extractOwnedSections,
  restoreOwnedSections,
  stripOwnedSectionMarkers,
} from "@/lib/owned-sections"
import type { RunRef } from "@/lib/runs"
import { createLineSplitter } from "@/rpc/lines"
import { isRecord } from "@/rpc/params"
import { PROTOCOL_VERSION, RpcError, RpcErrorCode, RpcPeer } from "@/rpc/peer"

export {
  ensureCommentHeaderOnRawJson,
  extractJsonComments,
  extractOwnedSections,
  formatCommentBlock,
  parseCommentedJson,
  parseFrontmatter,
  restoreOwnedSections,
  stringifyCommentedJson,
  stripJsonComments,
  stripOwnedSectionMarkers,
  type CommentedJsonFormatOptions,
  type ExtractedJsonComments,
}

/** Turns text into a lowercase file-name-safe slug of at most 48 characters, or "item" when nothing usable is left. */
export function slugify(value: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return s || "item"
}

/** Returns the first 16 bytes of the SHA-256 hash of the text as hex, used as the page version for wiki writes. */
export async function contentVersionHex(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  const view = new Uint8Array(digest, 0, 16)
  let hex = ""
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, "0")
  }
  return hex
}

/**
 * Replaces the plugin's marked section in a page, or adds it at the end when it is missing.
 * When there is no page yet, it builds one from the optional header text and the section.
 */
export function upsertOwnedSection(
  existingContent: string | null,
  pluginId: string,
  sectionName: string,
  sectionBody: string,
  newPageFrontmatterAndHeading?: string,
): string {
  const startMarker = `<!-- ${pluginId}:${sectionName}:start -->`
  const endMarker = `<!-- ${pluginId}:${sectionName}:end -->`
  const block = `${startMarker}\n${sectionBody.trim()}\n${endMarker}`

  if (!existingContent) {
    const header = (newPageFrontmatterAndHeading ?? "").trim()
    return header ? `${header}\n\n${block}\n` : `${block}\n`
  }

  const startIdx = existingContent.indexOf(startMarker)
  const endIdx = existingContent.indexOf(endMarker)
  if (startIdx !== -1 && endIdx > startIdx) {
    return `${existingContent.slice(0, startIdx)}${block}${existingContent.slice(endIdx + endMarker.length)}`
  }
  const trimmed = existingContent.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

/**
 * Places or updates an owned section directly beneath the first `#` heading (or right after YAML
 * frontmatter when no `#` heading exists), matching how person directory cards and photos sit at
 * the top of a page.
 */
export function upsertHeaderOwnedSection(
  existingContent: string | null,
  pluginId: string,
  sectionName: string,
  sectionBody: string,
  newPageFrontmatterAndHeading?: string,
): string {
  const startMarker = `<!-- ${pluginId}:${sectionName}:start -->`
  const endMarker = `<!-- ${pluginId}:${sectionName}:end -->`
  const block = `${startMarker}\n${sectionBody.trim()}\n${endMarker}`

  if (!existingContent) {
    const header = (newPageFrontmatterAndHeading ?? "").trim()
    return header ? `${header}\n\n${block}\n` : `${block}\n`
  }

  let normalized = existingContent.replace(/\r\n/g, "\n")
  const startIdx = normalized.indexOf(startMarker)
  const endIdx = normalized.indexOf(endMarker)
  if (startIdx !== -1 && endIdx > startIdx) {
    normalized = `${normalized.slice(0, startIdx)}${normalized.slice(endIdx + endMarker.length)}`
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd()
    normalized = `${normalized}\n`
  }

  let fmEnd = 0
  if (normalized.startsWith("---\n")) {
    const closeIdx = normalized.indexOf("\n---\n", 4)
    if (closeIdx !== -1) fmEnd = closeIdx + 5
  }
  const afterFm = normalized.slice(fmEnd)
  const h1Match = /^#\s+[^\n]+/m.exec(afterFm)
  const splitAt = h1Match ? fmEnd + (h1Match.index ?? 0) + h1Match[0].length : fmEnd
  const prefix = normalized.slice(0, splitAt).replace(/\n+$/, "")
  const suffix = normalized.slice(splitAt).replace(/^\n+/, "")
  if (!prefix) {
    return suffix ? `${block}\n\n${suffix}` : `${block}\n`
  }
  return suffix ? `${prefix}\n\n${block}\n\n${suffix}` : `${prefix}\n\n${block}\n`
}

/**
 * Thrown when a connector or plugin needs user setup (for example choosing a folder or signing in)
 * before it can run. Reported cleanly as `needsAttention` rather than a process crash.
 */
export class PluginConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PluginConfigurationError"
  }
}

export interface PluginMediaWriteResult {
  path: string
  written: boolean
  unchanged?: boolean
  dryRun?: boolean
}

/** A recent change to a page by another author. Don't undo it without new evidence. */
export interface PluginRecentChange {
  time: string
  author: string
  action: string
  reason?: string
  activity?: string
}

export interface PluginPageRead {
  path: string
  content: string
  version: string
  /** Changes by other authors in the last 30 days, newest first. */
  recentChanges: PluginRecentChange[]
}

export type SearchMethod = "hybrid" | "exact" | "bm25" | "fuzzy" | "phonetic" | "vector"

export interface PluginSearchOptions {
  topK?: number
  includeContent?: boolean
  method?: SearchMethod
  types?: string[]
  folders?: string[]
  dateFrom?: string
  dateTo?: string
}

export interface PluginChange {
  path: string
  action?: "write" | "delete"
  mode?: "apply" | "propose" | "discussion"
  section?: string
  content?: string
  baseVersion?: string
  reason: string
  evidence?: string[]
}

export interface PluginIndexEntry {
  path: string
  title: string
  description?: string
  /** 0 to 100; entries with 50 or more are placed where ingest always sees them. */
  priority?: number
}

export interface PluginChangeReceipt {
  path: string
  outcome: string
  reviewId?: string
  note?: string
}

export interface PluginSourceRecord {
  id: string
  title: string
  content: string
  date?: string
  relativePath?: string
  dataClass?: "public" | "internal" | "restricted"
  tags?: string[]
  people?: string[]
  projects?: string[]
}

export interface PluginSourceBatchRequest {
  records: PluginSourceRecord[]
  checkpoint?: string
  listingMode?: "cursor" | "full"
  completeListing?: boolean
  deletedIds?: string[]
  /** In a full listing, ids that still exist but were not submitted (for example left out by triage); never deleted. */
  presentIds?: string[]
  confirmLargeDelete?: boolean
}

export interface PluginSourceReceipt {
  id: string
  path: string
  status: string
  reason?: string
}

export interface PluginSourceBatchResult {
  receipts: PluginSourceReceipt[]
  checkpoint?: string
  deletedPaths?: string[]
  heldDeletions?: string[]
  warnings?: string[]
}

export interface PluginHealthStatus {
  healthy: boolean
  reason?: string
}

export interface PluginModelResult {
  text: string
  role: string
  provider: string
  model: string
}

export interface PluginTriageCandidate {
  id: string
  title: string
  content: string
  triageText?: string
  date?: string
  relativePath?: string
  dataClass?: "public" | "internal" | "restricted"
  tags?: string[]
  people?: string[]
  projects?: string[]
  headers?: Record<string, string>
  recipientCount?: number
  messageCount?: number
  attachmentCount?: number
  attachmentNames?: string[]
  /** Groups related items (one sender, one chat) so earlier verdicts in the group guide the model. */
  group?: string
  /** Facts your own rules found, such as "sent to a mailing list"; the model gets them as given. */
  facts?: string[]
  /** The line to use if the item lands in the weekly digest; the model's summary wins when it gives one. */
  digestLine?: string
}

export interface PluginTriageVerdict {
  scope: string
  value: string
  by: string
  knowledge?: string
  reason?: string
  category?: string
  massMail?: boolean
  doubt?: boolean
  people?: string[]
  /** The model's view of each attachment: whether it is worth keeping, and what it is about. */
  attachmentNotes?: Array<{ name: string; keep: boolean; gist?: string }>
}

/** Options for `ctx.sources.triage`; only `candidates` is required. */
export interface PluginTriageRequest {
  candidates: PluginTriageCandidate[]
  /** Ask the model; usually the connector's "Filter items with AI" setting. */
  useAi?: boolean
  /** Id of one of this plugin's `prompts` to use as the triage prompt; the host prompt is used when left out. */
  promptId?: string
  /** Extra lines added to the prompt for this call. */
  instructions?: string
  /** `"value"` (default) asks scope and value; `"scope-only"` only asks whether an item is work or personal. */
  mode?: "value" | "scope-only"
  /** Model role for the first look; defaults to the connector's `modelRole` setting. */
  role?: "light" | "medium" | "heavy"
  /** `"keep"` (default) keeps items the model could not judge; `"leave-out"` skips them until the next run. */
  onModelFailure?: "keep" | "leave-out"
}

export interface PluginTriageDecision {
  id: string
  action: "high" | "low" | "skip" | "inbox"
  redactedContent: string
  verdict: PluginTriageVerdict
  inShortBlock?: string
}

export interface PluginStagingItem<T = unknown> {
  id: string
  data: T
  messageCount?: number
  attachmentCount?: number
  latestIso?: string
}

export interface PluginAttachmentResult {
  name: string
  keep: boolean
  kind: "text" | "image" | "skipped"
  summary?: string
  reason?: string
}

export interface PluginManagedFile<T = unknown> {
  id: string
  path: string
  exists: boolean
  text: string
  data: T
}

export interface PluginCommandOutput {
  summary?: string
  stats?: Record<string, number>
  needsAttention?: string
}

export interface PluginRunContext {
  readonly runId: string
  readonly pluginId: string
  readonly command: string
  readonly dryRun: boolean
  readonly projectPath: string
  readonly config: Record<string, unknown>
  readonly prompts: Record<string, string>
  readonly credentials: Record<string, string>
  readonly input: Record<string, unknown>
  /** Why the run started, for example "manual", "preview" or an event such as "after ingest". */
  readonly trigger: string
  readonly signal: AbortSignal
  progress(update: {
    message?: string
    completed?: number
    total?: number
    stats?: Record<string, number>
  }): void
  log(text: string, options?: { level?: "info" | "warn" | "error"; refs?: RunRef[] }): void
  heartbeat(): void
  wiki: {
    list(): Promise<string[]>
    read(path: string): Promise<PluginPageRead>
    search(query: string, options?: PluginSearchOptions): Promise<unknown>
    graph(path: string): Promise<unknown>
    readiness(paths: string[]): Promise<unknown>
    writeMedia(path: string, base64: string): Promise<PluginMediaWriteResult>
  }
  models: {
    generate(options: {
      role?: "light" | "medium" | "heavy" | "vision"
      systemPrompt?: string
      userPrompt: string
      dataClass?: "public" | "internal" | "restricted"
      maxTokens?: number
    }): Promise<PluginModelResult>
    describeImage(options: {
      imageBase64: string
      mimeType?: string
      prompt?: string
      dataClass?: "public" | "internal" | "restricted"
      maxTokens?: number
    }): Promise<PluginModelResult>
  }
  changes: {
    submit(changes: PluginChange[], defaultMode?: "apply" | "propose" | "discussion"): Promise<PluginChangeReceipt[]>
  }
  index: {
    /** Replaces all of this plugin's entries in `index.md` and `overview.md`. */
    register(entries: PluginIndexEntry[]): Promise<{ pagesWritten: number }>
  }
  sources: {
    submit(batch: PluginSourceBatchRequest): Promise<PluginSourceBatchResult>
    status(pathOrId: string): Promise<unknown>
    triage(options: PluginTriageRequest): Promise<{ decisions: PluginTriageDecision[] }>
  }
  staging: {
    read<T = unknown>(id: string): Promise<PluginStagingItem<T> | null>
    write(record: PluginStagingItem): Promise<void>
    list<T = unknown>(): Promise<Array<PluginStagingItem<T>>>
  }
  attachments: {
    process(att: {
      name: string
      mimeType?: string
      base64?: string
      textContent?: string
      sizeBytes?: number
      dataClass?: "public" | "internal" | "restricted"
    }): Promise<PluginAttachmentResult>
  }
  files: {
    read<T = unknown>(id: string): Promise<PluginManagedFile<T>>
    write(id: string, data: unknown): Promise<PluginManagedFile>
  }
  state: {
    read(): Promise<Record<string, unknown>>
    write(nextState: Record<string, unknown>): Promise<void>
  }
}

export type PluginEvaluationDecision =
  | { action: "ignore" }
  | { action: "defer"; delayMs: number }
  | { action: "run"; input?: Record<string, unknown> }

export interface PluginDefinition {
  healthCheck?: (projectPath: string) => Promise<PluginHealthStatus> | PluginHealthStatus
  evaluateEvents?: (ctx: {
    projectPath: string
    events: unknown[]
    paths: string[]
    state: Record<string, unknown>
  }) => Promise<PluginEvaluationDecision> | PluginEvaluationDecision
  commands: Record<string, (ctx: PluginRunContext) => Promise<PluginCommandOutput | void>>
}

/** Returns the plugin definition unchanged; it exists so plugin code gets type checking on its definition. */
export function definePlugin(definition: PluginDefinition): PluginDefinition {
  return definition
}

/**
 * Starts the plugin process: it talks JSON-RPC with the host over standard input and output,
 * answers the host's calls with the plugin's commands, and exits when standard input closes.
 */
export function startPluginWorker(definition: PluginDefinition): void {
  let boundPluginId = ""
  let boundProjectPath = ""
  const cancelController = new AbortController()

  const peer = new RpcPeer({
    send: (line) => {
      process.stdout.write(`${line}\n`)
    },
    onProtocolError: (msg) => {
      process.stderr.write(`[plugin-sdk] protocol warning: ${msg}\n`)
    },
  })

  peer.handle("initialize", (params) => {
    const p = isRecord(params) ? params : {}
    if (p.protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        RpcErrorCode.InvalidRequest,
        `Protocol version mismatch: host sent ${String(p.protocolVersion)}, SDK expects ${PROTOCOL_VERSION}`,
      )
    }
    boundPluginId = typeof p.pluginId === "string" ? p.pluginId : ""
    boundProjectPath = typeof p.projectPath === "string" ? p.projectPath : ""
    return { protocolVersion: PROTOCOL_VERSION, ready: true }
  })

  peer.handle("events.evaluate", async (params) => {
    const p = isRecord(params) ? params : {}
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : boundProjectPath
    const events = Array.isArray(p.events) ? p.events : []
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === "string") : []
    const state = isRecord(p.state) ? p.state : {}
    if (!definition.evaluateEvents) {
      return { action: "run" }
    }
    return await definition.evaluateEvents({ projectPath, events, paths, state })
  })

  peer.handle("health.check", async (params) => {
    const p = isRecord(params) ? params : {}
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : boundProjectPath
    if (!definition.healthCheck) {
      return { healthy: true }
    }
    return await definition.healthCheck(projectPath)
  })

  peer.onNotification("run.cancel", () => {
    cancelController.abort()
  })

  peer.onNotification("shutdown", () => {
    setTimeout(() => process.exit(0), 10)
  })

  peer.handle("run.start", (params) => {
    const p = isRecord(params) ? params : {}
    const runId = typeof p.runId === "string" ? p.runId : "run"
    const command = typeof p.command === "string" ? p.command : "run"
    const handler = definition.commands[command]
    if (!handler) {
      throw new RpcError(RpcErrorCode.MethodNotFound, `Unknown plugin command "${command}"`)
    }

    const dryRun = p.dryRun === true
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : boundProjectPath
    const config = isRecord(p.configuration) ? p.configuration : {}
    const prompts: Record<string, string> = {}
    if (isRecord(p.prompts)) {
      for (const [k, v] of Object.entries(p.prompts)) {
        if (typeof v === "string") prompts[k] = v
      }
    }
    const credentials: Record<string, string> = {}
    if (isRecord(p.credentials)) {
      for (const [k, v] of Object.entries(p.credentials)) {
        if (typeof v === "string") credentials[k] = v
      }
    }
    const input = isRecord(p.input) ? p.input : {}
    const trigger = typeof p.trigger === "string" ? p.trigger : ""

    const ctx: PluginRunContext = {
      runId,
      pluginId: boundPluginId,
      command,
      dryRun,
      projectPath,
      config,
      prompts,
      credentials,
      input,
      trigger,
      signal: cancelController.signal,
      progress: (update) => {
        peer.notify("run.progress", {
          runId,
          message: update.message,
          completed: update.completed,
          total: update.total,
          stats: update.stats,
        })
      },
      log: (text, opts) => {
        peer.notify("run.log", {
          runId,
          text,
          level: opts?.level ?? "info",
          refs: opts?.refs,
        })
      },
      heartbeat: () => {
        peer.notify("run.heartbeat", { runId })
      },
      wiki: {
        list: async () => {
          const res = await peer.request<unknown>("wiki.list", {}, { signal: cancelController.signal })
          if (isRecord(res) && Array.isArray(res.paths)) {
            return res.paths.filter((x): x is string => typeof x === "string")
          }
          return []
        },
        read: async (relPath) => {
          const res = await peer.request<unknown>(
            "wiki.read",
            { path: relPath },
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || typeof res.content !== "string" || typeof res.version !== "string") {
            throw new Error(`Invalid wiki.read reply for "${relPath}"`)
          }
          return {
            path: typeof res.path === "string" ? res.path : relPath,
            content: res.content,
            version: res.version,
            recentChanges: Array.isArray(res.recentChanges)
              ? res.recentChanges.filter(isRecord).map((r) => ({
                time: String(r.time ?? ""),
                author: String(r.author ?? ""),
                action: String(r.action ?? ""),
                reason: typeof r.reason === "string" ? r.reason : undefined,
                activity: typeof r.activity === "string" ? r.activity : undefined,
              }))
              : [],
          }
        },
        search: (query, opts) =>
          peer.request(
            "wiki.search",
            {
              query,
              topK: opts?.topK,
              includeContent: opts?.includeContent,
              method: opts?.method,
              types: opts?.types,
              folders: opts?.folders,
              dateFrom: opts?.dateFrom,
              dateTo: opts?.dateTo,
            },
            { signal: cancelController.signal },
          ),
        graph: (relPath) =>
          peer.request("wiki.graph", { path: relPath }, { signal: cancelController.signal }),
        readiness: (paths) =>
          peer.request("wiki.readiness", { paths }, { signal: cancelController.signal }),
        writeMedia: async (relPath, base64) => {
          const res = await peer.request<unknown>(
            "wiki.writeMedia",
            { path: relPath, base64 },
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || typeof res.path !== "string") {
            throw new Error(`Invalid wiki.writeMedia reply for "${relPath}"`)
          }
          return {
            path: res.path,
            written: res.written === true,
            unchanged: res.unchanged === true,
            dryRun: res.dryRun === true,
          }
        },
      },
      models: {
        generate: async (opts) => {
          const res = await peer.request<unknown>(
            "models.generate",
            opts,
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || typeof res.text !== "string") {
            throw new Error("Invalid models.generate reply")
          }
          return {
            text: res.text,
            role: typeof res.role === "string" ? res.role : (opts.role ?? "light"),
            provider: typeof res.provider === "string" ? res.provider : "",
            model: typeof res.model === "string" ? res.model : "",
          }
        },
        describeImage: async (opts) => {
          const res = await peer.request<unknown>(
            "models.describeImage",
            opts,
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || typeof res.text !== "string") {
            throw new Error("Invalid models.describeImage reply")
          }
          return {
            text: res.text,
            role: "vision",
            provider: typeof res.provider === "string" ? res.provider : "",
            model: typeof res.model === "string" ? res.model : "",
          }
        },
      },
      changes: {
        submit: async (changes, defaultMode) => {
          const res = await peer.request<unknown>(
            "changes.submit",
            { changes, defaultMode },
            { signal: cancelController.signal },
          )
          if (isRecord(res) && Array.isArray(res.results)) {
            return res.results.flatMap((r) =>
              isRecord(r) && typeof r.path === "string" && typeof r.outcome === "string"
                ? [{
                    path: r.path,
                    outcome: r.outcome,
                    reviewId: typeof r.reviewId === "string" ? r.reviewId : undefined,
                    note: typeof r.note === "string" ? r.note : undefined,
                  }]
                : [],
            )
          }
          return []
        },
      },
      index: {
        register: async (entries) => {
          const res = await peer.request<unknown>("index.register", { entries }, { signal: cancelController.signal })
          return { pagesWritten: isRecord(res) && typeof res.pagesWritten === "number" ? res.pagesWritten : 0 }
        },
      },
      sources: {
        submit: (batch) =>
          peer.request<PluginSourceBatchResult>("sources.submit", batch, { signal: cancelController.signal }),
        status: (pathOrId) =>
          peer.request("sources.status", { path: pathOrId }, { signal: cancelController.signal }),
        triage: async (opts) => {
          const res = await peer.request<unknown>("sources.triage", opts, {
            signal: cancelController.signal,
          })
          if (!isRecord(res) || !Array.isArray(res.decisions)) {
            throw new Error("Invalid sources.triage reply")
          }
          return res as { decisions: PluginTriageDecision[] }
        },
      },
      staging: {
        read: async <T = unknown>(id: string) => {
          const res = await peer.request<unknown>(
            "staging.read",
            { id },
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || !isRecord(res.item)) return null
          return res.item as unknown as PluginStagingItem<T>
        },
        write: async (record) => {
          await peer.request("staging.write", record, { signal: cancelController.signal })
        },
        list: async <T = unknown>() => {
          const res = await peer.request<unknown>("staging.list", {}, {
            signal: cancelController.signal,
          })
          if (!isRecord(res) || !Array.isArray(res.items)) return []
          return res.items as Array<PluginStagingItem<T>>
        },
      },
      attachments: {
        process: async (att) => {
          const res = await peer.request<unknown>("attachments.process", att, {
            signal: cancelController.signal,
          })
          if (!isRecord(res) || typeof res.name !== "string") {
            throw new Error("Invalid attachments.process reply")
          }
          return res as unknown as PluginAttachmentResult
        },
      },
      files: {
        read: async <T = unknown>(id: string) => {
          const res = await peer.request<unknown>("files.read", { id }, { signal: cancelController.signal })
          if (!isRecord(res) || typeof res.path !== "string" || typeof res.text !== "string") {
            throw new Error(`Invalid files.read reply for "${id}"`)
          }
          return {
            id: typeof res.id === "string" ? res.id : id,
            path: res.path,
            exists: res.exists === true,
            text: res.text,
            data: res.data as T,
          }
        },
        write: async (id: string, data: unknown) => {
          const res = await peer.request<unknown>(
            "files.write",
            { id, data },
            { signal: cancelController.signal },
          )
          if (!isRecord(res) || typeof res.path !== "string" || typeof res.text !== "string") {
            throw new Error(`Invalid files.write reply for "${id}"`)
          }
          return {
            id: typeof res.id === "string" ? res.id : id,
            path: res.path,
            exists: true,
            text: res.text,
            data: res.data,
          }
        },
      },
      state: {
        read: async () => {
          const res = await peer.request<unknown>("state.read", {}, { signal: cancelController.signal })
          return isRecord(res) && isRecord(res.state) ? res.state : {}
        },
        write: async (nextState) => {
          await peer.request("state.write", { state: nextState }, { signal: cancelController.signal })
        },
      },
    }

    // Acknowledge run.start immediately so the input reader stays responsive for run.cancel and replies.
    setImmediate(() => {
      handler(ctx)
        .then(async (output) => {
          if (cancelController.signal.aborted) {
            process.exit(0)
            return
          }
          await peer.request("run.finish", {
            summary: output?.summary,
            stats: output?.stats,
            needsAttention: output?.needsAttention,
          })
        })
        .catch(async (err: unknown) => {
          if (cancelController.signal.aborted) {
            process.exit(0)
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          if (err instanceof PluginConfigurationError) {
            await peer
              .request("run.finish", {
                summary: "Waiting for setup",
                needsAttention: msg,
              })
              .catch(() => undefined)
            return
          }
          await peer
            .request("run.finish", {
              summary: "Run failed",
              error: msg,
            })
            .catch(() => {
              process.stderr.write(`[${boundPluginId || "plugin"}] error: ${msg}\n`)
              process.exit(1)
            })
        })
    })

    return { accepted: true }
  })

  const splitter = createLineSplitter((line) => peer.receive(line))
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => splitter(chunk))
  process.stdin.on("end", () => process.exit(0))
}

export interface CommonConnectorConfig {
  dataClass: "public" | "internal" | "restricted"
  lookbackDays: number
  confirmLargeDelete: boolean
  useAiTriage: boolean
  modelRole: "light" | "medium" | "heavy" | "vision"
  sourceFolder: string
}

/**
 * Reads the settings most importers share, with safe defaults for missing or invalid values.
 * The source folder is the first non-empty value among the given setting keys.
 */
export function readCommonConnectorConfig(
  ctx: Pick<PluginRunContext, "config">,
  folderKeys: readonly string[] = ["sourceFolder", "exportFolder", "reposRoot"],
): CommonConnectorConfig {
  const raw = ctx.config
  const dcRaw = raw.dataClass
  const dataClass: CommonConnectorConfig["dataClass"] =
    dcRaw === "public" || dcRaw === "restricted" ? dcRaw : "internal"

  const lookbackDays = typeof raw.lookbackDays === "number" && Number.isFinite(raw.lookbackDays)
    ? Math.max(1, Math.min(3650, Math.floor(raw.lookbackDays)))
    : 30

  const confirmLargeDelete = raw.confirmLargeDelete === true
  const useAiTriage = raw.useAiTriage === true
  const roleRaw = raw.modelRole
  const modelRole: CommonConnectorConfig["modelRole"] =
    roleRaw === "medium" || roleRaw === "heavy" || roleRaw === "vision" ? roleRaw : "light"

  let sourceFolder = ""
  for (const key of folderKeys) {
    const candidate = raw[key]
    if (typeof candidate === "string" && candidate.trim()) {
      sourceFolder = candidate.trim()
      break
    }
  }

  return {
    dataClass,
    lookbackDays,
    confirmLargeDelete,
    useAiTriage,
    modelRole,
    sourceFolder,
  }
}

export interface PluginFolderEntry {
  path: string
  includeSubdirs: boolean
}

/**
 * Turns a folder setting (one path, a list of paths, or a list of folder objects) into folder entries.
 * Duplicate paths are merged, ignoring case and slashes, and keep subfolders if any copy asked for them.
 */
export function normalizeFolderEntries(raw: unknown): PluginFolderEntry[] {
  const out: PluginFolderEntry[] = []
  const seen = new Map<string, number>()

  const pushEntry = (rawPath: string, includeSubdirs: boolean) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    const key = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    const existingIdx = seen.get(key)
    if (existingIdx !== undefined) {
      if (includeSubdirs && !out[existingIdx].includeSubdirs) {
        out[existingIdx] = { ...out[existingIdx], includeSubdirs: true }
      }
      return
    }
    seen.set(key, out.length)
    out.push({ path: trimmed, includeSubdirs })
  }

  if (typeof raw === "string") {
    pushEntry(raw, false)
    return out
  }
  if (!Array.isArray(raw)) return out

  for (const item of raw) {
    if (typeof item === "string") {
      pushEntry(item, false)
    } else if (isRecord(item) && typeof item.path === "string") {
      pushEntry(item.path, item.includeSubdirs === true)
    }
  }
  return out
}

/** Collects the folders from all the given setting keys into one list without duplicates. */
export function readConfiguredFolders(
  ctx: Pick<PluginRunContext, "config">,
  folderKeys: readonly string[] = [
    "folders",
    "reposFolders",
    "sourceFolders",
    "reposRoot",
    "exportFolder",
    "sourceFolder",
  ],
): PluginFolderEntry[] {
  const combined: PluginFolderEntry[] = []
  const seen = new Map<string, number>()
  for (const key of folderKeys) {
    const entries = normalizeFolderEntries(ctx.config[key])
    for (const entry of entries) {
      const normKey = entry.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
      const idx = seen.get(normKey)
      if (idx !== undefined) {
        if (entry.includeSubdirs && !combined[idx].includeSubdirs) {
          combined[idx] = { ...combined[idx], includeSubdirs: true }
        }
      } else {
        seen.set(normKey, combined.length)
        combined.push(entry)
      }
    }
  }
  return combined
}

/** Like readConfiguredFolders, but throws a configuration error that tells the user to add a folder when none is set. */
export function requireConfiguredFolders(
  ctx: Pick<PluginRunContext, "config">,
  pluginDisplayName: string,
  folderKeys: readonly string[] = [
    "folders",
    "reposFolders",
    "sourceFolders",
    "reposRoot",
    "exportFolder",
    "sourceFolder",
  ],
): PluginFolderEntry[] {
  const folders = readConfiguredFolders(ctx, folderKeys)
  if (folders.length === 0) {
    throw new PluginConfigurationError(
      `Add at least one folder in Settings, Activity, ${pluginDisplayName} first.`,
    )
  }
  return folders
}

const DEFAULT_SKIP_DIRS = new Set(["node_modules", "target", "dist", "build", "__pycache__"])

/**
 * Discovers directories matching `predicate` across a list of configured folders.
 * When `entry.includeSubdirs` is false, checks the folder itself and its immediate child folders.
 * When `entry.includeSubdirs` is true, walks nested subdirectories up to `maxDepth`.
 */
export async function discoverFoldersMatching(
  folders: readonly PluginFolderEntry[],
  predicate: (dirPath: string) => Promise<boolean> | boolean,
  options?: { maxDepth?: number; stopAtMatch?: boolean },
): Promise<string[]> {
  const maxDepth = Math.max(1, options?.maxDepth ?? 8)
  const stopAtMatch = options?.stopAtMatch !== false
  const found = new Map<string, string>()

  const record = (dirPath: string) => {
    const key = path.resolve(dirPath).toLowerCase()
    if (!found.has(key)) found.set(key, dirPath)
  }

  const walk = async (dir: string, depth: number, recursive: boolean): Promise<void> => {
    if (await predicate(dir)) {
      record(dir)
      if (stopAtMatch) return
    }
    if (!recursive && depth >= 1) return
    if (depth >= maxDepth) return

    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith(".") || DEFAULT_SKIP_DIRS.has(entry.name)) continue
      await walk(path.join(dir, entry.name), depth + 1, recursive)
    }
  }

  for (const folder of folders) {
    await walk(folder.path, 0, folder.includeSubdirs)
  }

  return Array.from(found.values()).sort((a, b) => a.localeCompare(b))
}

/** Returns the single configured source folder, or throws a configuration error that tells the user to choose one. */
export function requireConfiguredFolder(
  ctx: Pick<PluginRunContext, "config">,
  pluginDisplayName: string,
  folderKeys: readonly string[] = ["sourceFolder", "exportFolder", "reposRoot"],
): string {
  const { sourceFolder } = readCommonConnectorConfig(ctx, folderKeys)
  if (!sourceFolder) {
    throw new PluginConfigurationError(
      `Choose a folder in Settings, Activity, ${pluginDisplayName} first.`,
    )
  }
  return sourceFolder
}

/** Splits a setting on commas and new lines into trimmed, non-empty items; uses the fallback when the value is not text. */
export function splitCsvList(value: unknown, fallback: string = ""): string[] {
  const str = typeof value === "string" ? value : fallback
  return str
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Counts the accepted, unchanged and held-back deletions in the host's answer to a source submit. */
export function parseSourceSubmitCounts(submitRes: unknown): {
  accepted: number
  unchanged: number
  held: number
} {
  const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
  const accepted = receipts.filter(
    (r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project"),
  ).length
  const unchanged = receipts.filter((r) => isRecord(r) && r.status === "unchanged").length
  const held = isRecord(submitRes) && Array.isArray(submitRes.heldDeletions)
    ? submitRes.heldDeletions.length
    : 0
  return { accepted, unchanged, held }
}

/**
 * Sends an importer's source records to the host, saves the next plugin state, and builds the run summary.
 * In a dry run it only reports what would be sent.
 */
export async function submitConnectorBatch(
  ctx: PluginRunContext,
  options: {
    records: PluginSourceRecord[]
    checkpoint: string
    listingMode?: "cursor" | "full"
    completeListing?: boolean
    confirmLargeDelete?: boolean
    presentIds?: string[]
    itemLabel?: string
    totalSourceItems?: number
    extraStats?: Record<string, number>
    nextState?: Record<string, unknown>
  },
): Promise<PluginCommandOutput> {
  const itemCount = options.totalSourceItems ?? options.records.length
  const label = options.itemLabel ?? "item"
  if (ctx.dryRun) {
    return {
      summary: `Preview: ${itemCount} ${label}(s) grouped into ${options.records.length} source file(s)`,
      stats: {
        itemsRead: itemCount,
        sourceFiles: options.records.length,
        ...(options.extraStats ?? {}),
      },
    }
  }

  let accepted = 0
  let unchanged = 0
  let held = 0

  if (options.records.length > 0 || options.completeListing) {
    const submitRes = await ctx.sources.submit({
      records: options.records,
      checkpoint: options.checkpoint,
      listingMode: options.listingMode ?? "cursor",
      completeListing: options.completeListing === true,
      confirmLargeDelete: options.confirmLargeDelete === true,
      ...(options.presentIds?.length ? { presentIds: options.presentIds } : {}),
    })
    const counts = parseSourceSubmitCounts(submitRes)
    accepted = counts.accepted
    unchanged = counts.unchanged
    held = counts.held
  }

  if (options.nextState) {
    await ctx.state.write(options.nextState)
  }

  const heldSuffix = held > 0 ? `, ${held} deletion(s) held` : ""
  const summary = itemCount === 0 && accepted === 0 && held === 0
    ? `No new ${label}s since last sync`
    : `Synced ${itemCount} ${label}(s): ${accepted} new or updated, ${unchanged} unchanged${heldSuffix}`

  return {
    summary,
    stats: {
      itemsRead: itemCount,
      accepted,
      unchanged,
      held,
      sourcesAccepted: accepted,
      sourcesUnchanged: unchanged,
      ...(held > 0 ? { deletionsHeld: held } : {}),
      ...(options.extraStats ?? {}),
    },
    needsAttention:
      held > 0
        ? `Held back ${held} deletion(s) because more than 10% of sources disappeared at once. Turn on "Confirm bulk deletions" in plugin settings to remove them.`
        : undefined,
  }
}
