/**
 * Shared platform services for plugins, built-in librarians, and worker callers:
 * - page link graph neighborhood (backed by the Rust core's get_page_links)
 * - page readiness (written, linked, searchable)
 * - role-based model calls ("light", "medium", "heavy", "vision") with project data-class enforcement
 */
import { fileExists, readFile } from "@/commands/fs"
import { invoke } from "@/commands/host"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
import { resolveModelRoleConfig } from "@/lib/llm-task-routing"
import { normalizePath } from "@/lib/path-utils"
import { settings } from "@/ports"
import { isRecord } from "@/rpc/params"
import type { LlmConfig, ModelRole, ReasoningConfig } from "@/stores/wiki-store"

export type { ModelRole }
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

/** Returns a short version id for page text: the first 16 bytes of its SHA-256 fingerprint as hex. */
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

/** Asks the Rust core for a page's outgoing links, backlinks and links to missing pages. */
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

/**
 * Reports for each page whether it is written, linked and searchable.
 * Searchable only checks that the search index has any chunks at all, not this page in particular.
 */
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

/** Reads `.llm-wiki/data-policy.json`; returns an empty policy when the file is missing or invalid. */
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

/** Throws when `content` is marked `data_class: restricted` and the policy keeps it from `provider`. */
export async function assertContentAllowedForProvider(
  projectPath: string,
  provider: string,
  content: string,
  label: string,
): Promise<void> {
  const raw = parseFrontmatter(content).frontmatter?.data_class
  const dataClass = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  if (dataClass !== "restricted") return
  const policy = await loadProjectDataPolicy(projectPath)
  if (isProviderAllowedForDataClass(provider, "restricted", policy)) return
  throw new Error(
    `${label} is marked restricted, and the project data policy does not allow sending it to "${provider}". ` +
      "Use a local model, or allow this provider in Settings, Activity, Processing sources.",
  )
}

/**
 * A per-provider list in the policy decides first. Otherwise public and internal data may go anywhere,
 * and restricted data only to Ollama or to providers the policy allows.
 */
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

/** Returns the model settings for a role and its thinking setting; the light role has thinking off unless set otherwise. */
export function resolveModelConfigForRole(role: ModelRole): {
  config: LlmConfig
  reasoning?: ReasoningConfig
} {
  const s = settings()
  const profile = s.taskModelRouting.roleProfiles?.[role]
  const base = resolveModelRoleConfig(
    role,
    s.llmConfig,
    s.providerConfigs,
    s.taskModelRouting,
    s.customLlmPresets,
  )
  const defaultReasoning: ReasoningConfig | undefined =
    role === "light" ? (base.ingestReasoning ?? { mode: "off" }) : base.reasoning
  return { config: base, reasoning: profile?.reasoning ?? defaultReasoning }
}

/** Raises the output token limit to leave room for thinking: twice as much for medium, four times for high or max. */
function scaleMaxTokensForReasoning(
  maxTokens: number | undefined,
  reasoning: ReasoningConfig | undefined,
): number | undefined {
  if (!maxTokens || !Number.isFinite(maxTokens) || maxTokens <= 0) return maxTokens
  if (!reasoning) return maxTokens
  if (reasoning.mode === "medium") return Math.round(maxTokens * 2)
  if (reasoning.mode === "high" || reasoning.mode === "max") return Math.round(maxTokens * 4)
  return maxTokens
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

/** Sends a prompt to the model for the given role (light when not set) and returns the full answer text. Throws when no model is set or the data policy forbids it. */
export async function generateWithModelRole(
  req: ModelGenerateRequest,
): Promise<ModelGenerateResult> {
  const role: ModelRole =
    req.role === "medium" || req.role === "heavy" || req.role === "vision"
      ? req.role
      : "light"
  const dataClass: DataClass =
    req.dataClass === "restricted" || req.dataClass === "public" ? req.dataClass : "internal"
  const { config: cfg, reasoning } = resolveModelConfigForRole(role)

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

  const scaledMaxTokens = scaleMaxTokensForReasoning(req.maxTokens, reasoning)
  const hasExplicitRoleReasoning = Boolean(settings().taskModelRouting.roleProfiles?.[role]?.reasoning)
  const overrides = {
    ...(scaledMaxTokens ? { max_tokens: scaledMaxTokens } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(hasExplicitRoleReasoning ? { forceReasoningEffort: true } : {}),
  }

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
    Object.keys(overrides).length > 0 ? overrides : undefined,
  )

  return {
    text,
    role,
    provider: cfg.provider,
    model: cfg.model,
  }
}

export interface ModelDescribeImageRequest {
  projectPath: string
  imageBase64: string
  mimeType?: string
  prompt?: string
  dataClass?: DataClass
  maxTokens?: number
  signal?: AbortSignal
}

/** Asks the vision model to describe an image in one or two sentences, or to answer DECORATIVE for logos and dividers. */
export async function describeImageWithModelRole(
  req: ModelDescribeImageRequest,
): Promise<ModelGenerateResult> {
  const dataClass: DataClass =
    req.dataClass === "restricted" || req.dataClass === "public" ? req.dataClass : "internal"
  const { config: cfg, reasoning } = resolveModelConfigForRole("vision")

  if (!hasUsableLlm(cfg)) {
    throw new Error('No AI model is configured for role "vision"')
  }

  const policy = await loadProjectDataPolicy(req.projectPath)
  if (!isProviderAllowedForDataClass(cfg.provider, dataClass, policy)) {
    throw new Error(
      `Refused to send "${dataClass}" image data to model provider "${cfg.provider}" (not allowed by project data policy)`,
    )
  }

  const mime = req.mimeType && req.mimeType.startsWith("image/") ? req.mimeType : "image/png"
  const cleanB64 = req.imageBase64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "")
  const promptText =
    req.prompt?.trim() ||
    "Describe what this image shows in 1-2 concise factual sentences. If it is purely a decorative logo, email signature banner, social icon, or divider, reply with exactly: DECORATIVE"

  const messages: ChatMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: promptText },
        { type: "image", mediaType: mime, dataBase64: cleanB64 },
      ],
    },
  ]

  const scaledMaxTokens = scaleMaxTokensForReasoning(req.maxTokens ?? 300, reasoning)
  const hasExplicitRoleReasoning = Boolean(settings().taskModelRouting.roleProfiles?.vision?.reasoning)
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
    {
      ...(scaledMaxTokens ? { max_tokens: scaledMaxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(hasExplicitRoleReasoning ? { forceReasoningEffort: true } : {}),
    },
  )

  return {
    text: text.trim(),
    role: "vision",
    provider: cfg.provider,
    model: cfg.model,
  }
}
