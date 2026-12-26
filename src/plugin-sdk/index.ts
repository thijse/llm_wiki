/**
 * TypeScript SDK for LLM Wiki Node plugins (`@llm-wiki/plugin-sdk`).
 * Each Node plugin bundles its own copy of this SDK so plugins never share runtime dependencies.
 * Pure text helpers run locally; shared state and wiki reads/writes go over JSON-RPC 2.0 to the host.
 */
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
  extractOwnedSections,
  parseFrontmatter,
  restoreOwnedSections,
  stripOwnedSectionMarkers,
}

export function slugify(value: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return s || "item"
}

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

export interface PluginPageRead {
  path: string
  content: string
  version: string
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
  confirmLargeDelete?: boolean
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
  }
  models: {
    generate(options: {
      role?: "light" | "heavy" | "vision"
      systemPrompt?: string
      userPrompt: string
      dataClass?: "public" | "internal" | "restricted"
      maxTokens?: number
    }): Promise<{ text: string; role: string; provider: string; model: string }>
  }
  changes: {
    submit(changes: PluginChange[], defaultMode?: "apply" | "propose" | "discussion"): Promise<PluginChangeReceipt[]>
  }
  sources: {
    submit(batch: PluginSourceBatchRequest): Promise<unknown>
    status(pathOrId: string): Promise<unknown>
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
  healthCheck?: (projectPath: string) => Promise<{ healthy: boolean; reason?: string }> | { healthy: boolean; reason?: string }
  evaluateEvents?: (ctx: {
    projectPath: string
    events: unknown[]
    paths: string[]
    state: Record<string, unknown>
  }) => Promise<PluginEvaluationDecision> | PluginEvaluationDecision
  commands: Record<string, (ctx: PluginRunContext) => Promise<PluginCommandOutput | void>>
}

export function definePlugin(definition: PluginDefinition): PluginDefinition {
  return definition
}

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
      sources: {
        submit: (batch) =>
          peer.request("sources.submit", batch, { signal: cancelController.signal }),
        status: (pathOrId) =>
          peer.request("sources.status", { path: pathOrId }, { signal: cancelController.signal }),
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
        .catch((err: unknown) => {
          if (cancelController.signal.aborted) {
            process.exit(0)
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          process.stderr.write(`[${boundPluginId || "plugin"}] error: ${msg}\n`)
          process.exit(1)
        })
    })

    return { accepted: true }
  })

  const splitter = createLineSplitter((line) => peer.receive(line))
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => splitter(chunk))
  process.stdin.on("end", () => process.exit(0))
}
