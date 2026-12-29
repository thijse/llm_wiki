/**
 * Wiki search from the app window. The search itself runs in the Rust core; this file turns the user's
 * choices on the search screen into options for it and makes the result paths absolute.
 */
import { invoke } from "@tauri-apps/api/core"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface ImageRef {
  url: string
  alt: string
}

export interface SearchResult {
  path: string
  title: string
  snippet: string
  titleMatch: boolean
  score: number
  vectorScore?: number
  images: ImageRef[]
  /** Which search part found the page: keyword, vector, hybrid, graph, exact, bm25, fuzzy or phonetic. */
  matchedBy?: string
  /** Short English notes on why the page matched, from the backend. */
  matchReasons?: string[]
  graphRelatedTo?: string[]
}

export const SEARCH_METHODS = ["hybrid", "exact", "bm25", "fuzzy", "phonetic", "vector"] as const
export type SearchMethod = (typeof SEARCH_METHODS)[number]

/** What the user picked in the search screen. Empty strings mean "no filter". */
export interface SearchChoices {
  method: SearchMethod
  folder: string
  type: string
  dateFrom: string
  dateTo: string
}

export const DEFAULT_SEARCH_CHOICES: SearchChoices = {
  method: "hybrid",
  folder: "",
  type: "",
  dateFrom: "",
  dateTo: "",
}

/** The options object for the backend `search_project` command. */
export interface BackendSearchOptions {
  method?: SearchMethod
  types?: string[]
  folders?: string[]
  dateFrom?: string
  dateTo?: string
}

/** Splits comma-separated text into trimmed, non-empty parts. */
function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * Turn the screen choices into backend options. Returns undefined when the
 * user kept the default (hybrid, no filters), so the call stays as before.
 */
export function buildSearchOptions(choices: SearchChoices): BackendSearchOptions | undefined {
  const options: BackendSearchOptions = {}
  if (choices.method !== "hybrid") options.method = choices.method
  const folders = splitList(choices.folder)
  if (folders.length > 0) options.folders = folders
  const types = splitList(choices.type)
  if (types.length > 0) options.types = types
  if (choices.dateFrom.trim()) options.dateFrom = choices.dateFrom.trim()
  if (choices.dateTo.trim()) options.dateTo = choices.dateTo.trim()
  return Object.keys(options).length > 0 ? options : undefined
}

/** How many filters (not counting the method) are set. */
export function countActiveFilters(choices: SearchChoices): number {
  return [choices.folder, choices.type, choices.dateFrom, choices.dateTo].filter(
    (value) => value.trim().length > 0,
  ).length
}

interface BackendSearchResponse {
  // Reserved for result badges/debug UI. The backend already returns these
  // signals so API and WebView search share the same retrieval contract.
  mode: "keyword" | "vector" | "hybrid"
  results: SearchResult[]
  tokenHits: number
  vectorHits: number
  graphHits?: number
}

const STOP_WORDS = new Set([
  "的", "是", "了", "什么", "在", "有", "和", "与", "对", "从",
  "the", "is", "a", "an", "what", "how", "are", "was", "were",
  "do", "does", "did", "be", "been", "being", "have", "has", "had",
  "it", "its", "in", "on", "at", "to", "for", "of", "with", "by",
  "this", "that", "these", "those",
])

/**
 * Splits a query into lower-case search words, dropping very short and common words. Chinese words are
 * also split into pairs of characters and single characters, since Chinese has no spaces.
 */
export function tokenizeQuery(query: string): string[] {
  const rawTokens = query
    .toLowerCase()
    .split(/[\s,，。！？、；：""''（）()\-_/\\·~～…]+/)
    .filter((t) => t.length > 1)
    .filter((t) => !STOP_WORDS.has(t))

  const tokens: string[] = []
  for (const token of rawTokens) {
    const hasCJK = /[\u4e00-\u9fff\u3400-\u4dbf]/.test(token)
    if (hasCJK && token.length > 2) {
      const chars = [...token]
      for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1])
      for (const ch of chars) {
        if (!STOP_WORDS.has(ch)) tokens.push(ch)
      }
      tokens.push(token)
    } else {
      tokens.push(token)
    }
  }
  return [...new Set(tokens)]
}

/** Asks the Rust core for the 20 best matching pages; returns nothing for an empty query. */
export async function searchWiki(
  projectPath: string,
  query: string,
  options?: BackendSearchOptions,
): Promise<SearchResult[]> {
  if (!query.trim()) return []
  const pp = normalizePath(projectPath)
  const embCfg = useWikiStore.getState().embeddingConfig

  const response = await invoke<BackendSearchResponse>("search_project", {
    projectPath: pp,
    query,
    topK: 20,
    includeContent: false,
    queryEmbedding: null,
    embeddingConfig: embCfg,
    ...(options ? { options } : {}),
  })

  return response.results.map((result) => ({
    ...result,
    path: `${pp}/${normalizePath(result.path).replace(/^\/+/, "")}`,
  }))
}
