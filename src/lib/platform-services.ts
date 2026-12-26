/**
 * Shared platform services for plugins, built-in librarians, and worker callers:
 * - page link graph neighborhood (backed by the Rust core's get_page_links)
 * - page readiness (written, linked, searchable)
 * - role-based model calls ("light", "heavy", "vision") with project data-class enforcement
 */
import { fileExists, readFile } from "@/commands/fs"
import { invoke } from "@/commands/host"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
import { getTaskLlmConfig } from "@/lib/llm-task-routing"
import { normalizePath } from "@/lib/path-utils"
import { settings } from "@/ports"
import { isRecord } from "@/rpc/params"
import type { LlmConfig } from "@/stores/wiki-store"

export type ModelRole = "light" | "heavy" | "vision"
export type DataClass = "public" | "internal" | "restricted"

export interface PageLinkItem {
  title: string
  path?: string | null
  snippet?: string | null
}

export interface PageGraphNeighborhood {
  outgoing: PageLinkItem[]
  backlinks: PageLinkItem[]
  missing: PageLinkItem[]
}

export interface PageReadiness {
  path: string
  written: boolean
  version?: string
  linked: boolean
  searchable: boolean
}

export interface WikiReadinessResult {
  pages: PageReadiness[]
  allReady: boolean
}

export interface DataPolicy {
  /** Providers allowed to process `restricted` content; `ollama` is allowed by default. */
  allowedRestrictedProviders?: string[]
  /** Optional explicit list of allowed data classes per provider name. */
  allowedClassesByProvider?: Record<string, string[]>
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

export async function getWikiPageGraph(
  projectPath: string,
  relPath: string,
): Promise<PageGraphNeighborhood> {
  const pp = normalizePath(projectPath)
  const rel = relPath.replace(/\\/g, "/").replace(/^\/+/, "")
  const fullPath = `${pp}/${rel}`
  return invoke<PageGraphNeighborhood>("get_page_links", {
    projectPath: pp,
    filePath: fullPath,
  })
}

export async function getWikiReadiness(
  projectPath: string,
  relPaths: readonly string[],
): Promise<WikiReadinessResult> {
  const pp = normalizePath(projectPath)
  const { embeddingConfig } = settings()
  let totalChunks = 0
  if (embeddingConfig.enabled) {
    totalChunks = await invoke<number>("vector_count_chunks", { projectPath: pp }).catch(() => 0)
  }

  const pages: PageReadiness[] = []
  for (const rawPath of relPaths) {
    const rel = rawPath.replace(/\\/g, "/").replace(/^\/+/, "")
    const fullPath = `${pp}/${rel}`
    const exists = await fileExists(fullPath).catch(() => false)
    if (!exists) {
      pages.push({ path: rel, written: false, linked: false, searchable: false })
      continue
    }
    const content = await readFile(fullPath).catch(() => "")
    const version = await contentVersionHex(content)
    const links = await getWikiPageGraph(pp, rel).catch(() => ({
      outgoing: [],
      backlinks: [],
      missing: [],
    }))
    const linked = links.outgoing.length > 0 || links.backlinks.length > 0
    const searchable = !embeddingConfig.enabled || totalChunks > 0
    pages.push({ path: rel, written: true, version, linked, searchable })
  }

  return {
    pages,
    allReady: pages.every((p) => p.written && p.searchable),
  }
}

async function loadProjectDataPolicy(projectPath: string): Promise<DataPolicy> {
  try {
    const rawText = await readFile(`${normalizePath(projectPath)}/.llm-wiki/data-policy.json`)
    const parsed: unknown = JSON.parse(rawText)
    if (!isRecord(parsed)) return {}
    const allowedRestrictedProviders = Array.isArray(parsed.allowedRestrictedProviders)
      ? parsed.allowedRestrictedProviders.filter((x): x is string => typeof x === "string")
      : undefined
    const allowedClassesByProvider: Record<string, string[]> = {}
    if (isRecord(parsed.allowedClassesByProvider)) {
      for (const [k, v] of Object.entries(parsed.allowedClassesByProvider)) {
        if (Array.isArray(v)) {
          allowedClassesByProvider[k] = v.filter((x): x is string => typeof x === "string")
        }
      }
    }
    return { allowedRestrictedProviders, allowedClassesByProvider }
  } catch {
    return {}
  }
}

export function isProviderAllowedForDataClass(
  provider: string,
  dataClass: DataClass,
  policy: DataPolicy,
): boolean {
  const byProv = policy.allowedClassesByProvider?.[provider]
  if (byProv) {
    return byProv.includes(dataClass)
  }
  if (dataClass === "public" || dataClass === "internal") {
    return true
  }
  // Restricted content is allowed only on local Ollama or providers explicitly approved in data-policy.json.
  if (provider === "ollama") return true
  return Boolean(policy.allowedRestrictedProviders?.includes(provider))
}

function resolveModelConfigForRole(role: ModelRole): LlmConfig {
  const s = settings()
  if (role === "light") {
    return getTaskLlmConfig("ingest")
  }
  if (role === "vision") {
    if (s.multimodalConfig.enabled && !s.multimodalConfig.useMainLlm) {
      return {
        provider: s.multimodalConfig.provider,
        apiKey: s.multimodalConfig.apiKey,
        model: s.multimodalConfig.model,
        ollamaUrl: s.multimodalConfig.ollamaUrl,
        customEndpoint: s.multimodalConfig.customEndpoint,
        azureApiVersion: s.multimodalConfig.azureApiVersion,
        azureModelFamily: s.multimodalConfig.azureModelFamily,
        apiMode: s.multimodalConfig.apiMode,
        maxContextSize: s.llmConfig.maxContextSize,
      }
    }
    return getTaskLlmConfig("chat")
  }
  return getTaskLlmConfig("chat")
}

export interface ModelGenerateRequest {
  projectPath: string
  role?: ModelRole
  systemPrompt?: string
  userPrompt: string
  dataClass?: DataClass
  maxTokens?: number
  signal?: AbortSignal
}

export interface ModelGenerateResult {
  text: string
  role: ModelRole
  provider: string
  model: string
}

export async function generateWithModelRole(
  req: ModelGenerateRequest,
): Promise<ModelGenerateResult> {
  const role: ModelRole = req.role === "heavy" || req.role === "vision" ? req.role : "light"
  const dataClass: DataClass =
    req.dataClass === "restricted" || req.dataClass === "public" ? req.dataClass : "internal"
  const cfg = resolveModelConfigForRole(role)

  if (!hasUsableLlm(cfg)) {
    throw new Error(`No AI model is configured for role "${role}"`)
  }

  const policy = await loadProjectDataPolicy(req.projectPath)
  if (!isProviderAllowedForDataClass(cfg.provider, dataClass, policy)) {
    throw new Error(
      `Refused to send "${dataClass}" data to model provider "${cfg.provider}" (not allowed by project data policy)`,
    )
  }

  const messages: ChatMessage[] = []
  if (req.systemPrompt?.trim()) {
    messages.push({ role: "system", content: req.systemPrompt })
  }
  messages.push({ role: "user", content: req.userPrompt })

  let text = ""
  await streamChat(
    cfg,
    messages,
    {
      onToken: (tok) => {
        text += tok
      },
      onDone: () => {},
      onError: (err) => {
        throw err
      },
    },
    req.signal,
    req.maxTokens ? { max_tokens: req.maxTokens } : undefined,
  )

  return {
    text,
    role,
    provider: cfg.provider,
    model: cfg.model,
  }
}
