/**
 * I/O wrapper that connects the pure dedup algorithm in dedup.ts
 * to the project's filesystem + LLM. The UI layer calls these
 * functions; everything below is about read/write/spawn-llm so
 * the algorithm core stays testable without mocks of all that.
 */
import { moveChangeRecords } from "@/commands/change-records"
import { listDirectory, readFile, writeFile, deleteFile } from "@/commands/fs"
import { basedOn } from "@/commands/write-context"
import { streamChat } from "@/lib/llm-client"
import { carryOwnedSections } from "@/lib/owned-sections"
import {
  candidatePairs,
  clusterByPairs,
  DuplicatePrefilterCancelledError,
  type CandidatePair,
  type Page as DedupEmbeddingPage,
} from "@/lib/dedup_embedding"
import { loadEmbeddingConfig } from "@/lib/project-store"
import { normalizePath } from "@/lib/path-utils"
import { reviews, runs } from "@/ports"
import type { EmbeddingConfig, LlmConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

/**
 * Detection emits a bounded JSON list of duplicate groups — a few tens
 * of tokens per group — so a modest cap covers even a very duplicate-
 * heavy wiki. The cap's real job is a safety net: without it, a model
 * that ignores the reasoning-off lever (an unrecognized reasoning model
 * behind a custom endpoint, e.g. a vLLM Nemotron build) could stream
 * chain-of-thought unbounded until the 30-min backstop fires — which
 * surfaces to the user as a bare "request cancelled". Capping turns a
 * 30-min hang into a fast (truncated) response instead.
 */
const DEDUP_DETECTION_MAX_TOKENS = 8_192
// Conservative defaults: keep enough neighbors for recall while cutting the
// LLM detector prompt into small candidate batches. The threshold is deliberately
// below "near duplicate" territory because this tool must catch cross-language
// aliases, where cosine scores can be weaker on non-multilingual embedders.
const DEDUP_PREFILTER_TOP_K = 8
const DEDUP_PREFILTER_THRESHOLD = 0.68
const DEDUP_PREFILTER_MAX_PAGES = 5_000
const DEDUP_DETECTOR_BATCH_SUMMARIES = 80
const DEDUP_FALLBACK_BATCH_OVERLAP = 8
const DEDUP_EMPTY_PREFILTER_FULL_SCAN_LIMIT = 250

/**
 * Merge rewrites a COMPLETE page that gets written to disk, so it needs
 * a generous cap that won't truncate the canonical content. 16K tokens
 * is ~64KB of text — far beyond any realistic merged entity/concept
 * page — while still bounding a runaway short of the 30-min backstop.
 * Kept local (not the ingest generation ladder) so this module doesn't
 * drag in the heavy ingest dependency graph.
 */
const DEDUP_MERGE_MAX_TOKENS = 16_384
import {
  detectDuplicateGroups,
  extractEntitySummary,
  mergeDuplicateGroup,
  rewriteIndexMd,
  type DedupLlmCall,
  type DuplicateGroup,
  type EntitySummary,
  type MergeResult,
} from "./dedup"
import { loadNotDuplicates } from "./dedup-storage"
import { resolveIngestReasoning } from "@/lib/reasoning-capabilities"

/**
 * Wrap streamChat into the (system, user, signal) → string shape
 * the dedup module expects. Same pattern page-merge uses — keeps
 * the algorithm modules free of any LlmConfig knowledge.
 *
 * `maxTokens` is required, not defaulted: detection and merge have
 * very different output-size needs (a tiny JSON list vs. a complete
 * rewritten page), and silently sharing one cap risks truncating a
 * merged page on disk. Forcing each caller to state its budget makes
 * that choice explicit.
 */
export function buildDedupLlmCall(
  llmConfig: LlmConfig,
  maxTokens: number,
): DedupLlmCall {
  return async (systemPrompt, userMessage, signal) => {
    let result = ""
    let streamError: Error | null = null
    await new Promise<void>((resolve) => {
      streamChat(
        llmConfig,
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
        {
          onToken: (t) => {
            result += t
          },
          onDone: () => resolve(),
          onError: (err) => {
            streamError = err
            resolve()
          },
        },
        signal,
        // Dedup detection + merge want compact JSON. Keep the output capped;
        // reasoning defaults off but remains configurable for models that
        // require it.
        { temperature: 0.1, reasoning: resolveIngestReasoning(llmConfig), max_tokens: maxTokens },
      ).catch((err) => {
        streamError = err instanceof Error ? err : new Error(String(err))
        resolve()
      })
    })
    if (streamError) throw streamError
    return result
  }
}

/** Walk a FileNode tree, yielding every .md file under a given prefix. */
function* walkMd(nodes: FileNode[], prefix: string): Generator<FileNode> {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) yield* walkMd(node.children, prefix)
      continue
    }
    if (node.name.endsWith(".md") && node.path.includes(`${prefix}/`)) {
      yield node
    }
  }
}

/** Convert an absolute filesystem path to a wiki-relative one
 *  (`<project>/wiki/entities/foo.md` → `wiki/entities/foo.md`). */
function toWikiRelative(projectPath: string, absPath: string): string {
  const pp = normalizePath(projectPath)
  const norm = normalizePath(absPath)
  if (norm.startsWith(`${pp}/`)) return norm.slice(pp.length + 1)
  return norm
}

/**
 * Walk wiki/entities/ and wiki/concepts/, build summaries.
 * Pages that fail to parse (no frontmatter, etc.) are skipped
 * silently — they can't participate in dedup anyway.
 */
export async function loadAllEntitySummaries(
  projectPath: string,
): Promise<EntitySummary[]> {
  const pp = normalizePath(projectPath)
  const tree = await listDirectory(pp)
  const out: EntitySummary[] = []
  for (const prefix of ["wiki/entities", "wiki/concepts"]) {
    for (const node of walkMd(tree, prefix)) {
      try {
        const content = await readFile(node.path)
        const rel = toWikiRelative(pp, node.path)
        const summary = extractEntitySummary(rel, content)
        if (summary) out.push(summary)
      } catch {
        // best-effort — skip unreadable pages
      }
    }
  }
  return out
}

/** Read every .md under wiki/ as { path, content }. The path is
 *  the wiki-relative form callers downstream use. */
export async function loadAllWikiPages(
  projectPath: string,
): Promise<{ path: string; content: string }[]> {
  const pp = normalizePath(projectPath)
  const tree = await listDirectory(pp)
  const out: { path: string; content: string }[] = []
  for (const node of walkMd(tree, "wiki")) {
    try {
      const content = await readFile(node.path)
      out.push({ path: toWikiRelative(pp, node.path), content })
    } catch {
      // ignore
    }
  }
  return out
}

export interface DuplicateDetectionProgress {
  stage: "loading" | "embedding" | "scanning"
  completed: number
  total: number
}

export interface DuplicateDetectionOptions {
  signal?: AbortSignal
  onProgress?: (progress: DuplicateDetectionProgress) => void
  /** Called with the id of the run that records this scan. */
  onRun?: (runId: string) => void
}

type ScanOptions = DuplicateDetectionOptions & { notDuplicates?: string[][] }

const STAGE_TEXT: Record<DuplicateDetectionProgress["stage"], string> = {
  loading: "Reading pages",
  embedding: "Comparing pages",
  scanning: "Asking the AI about likely duplicates",
}

/**
 * Stage 1 + 2 from the user's perspective: scan the project for
 * duplicate-candidate groups. Reads notDuplicates whitelist from
 * disk so previously-confirmed false-positives don't reappear.
 */
export async function runDuplicateDetection(
  projectPath: string,
  llmConfig: LlmConfig,
  options: DuplicateDetectionOptions = {},
): Promise<DuplicateGroup[]> {
  const run = runs().start({ activity: "duplicate-scan", projectPath: normalizePath(projectPath), trigger: "manual", step: STAGE_TEXT.loading })
  options.onRun?.(run)
  try {
    const groups = await detectDuplicates(projectPath, llmConfig, {
      ...options,
      onProgress: (progress) => {
        runs().update(run, { step: STAGE_TEXT[progress.stage], progress: { done: progress.completed, total: progress.total } })
        options.onProgress?.(progress)
      },
    })
    runs().update(run, { stats: { groups: groups.length } })
    runs().finish(run, {
      state: "done",
      step: groups.length === 0 ? "No duplicates found" : `${groups.length} group(s) of possible duplicates; see Review, Duplicates`,
    })
    return groups
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) {
      runs().finish(run, { state: "stopped", step: "Stopped" })
    } else {
      runs().finish(run, { state: "failed", step: "Duplicate scan failed", error: err instanceof Error ? err.message : String(err) })
    }
    throw err
  }
}

/** Finds groups of wiki pages that may describe the same thing. Uses embeddings to pick candidates when they are set up, and otherwise asks the model about all pages in batches. */
async function detectDuplicates(
  projectPath: string,
  llmConfig: LlmConfig,
  options: DuplicateDetectionOptions,
): Promise<DuplicateGroup[]> {
  options.onProgress?.({ stage: "loading", completed: 0, total: 1 })
  const summaries = await loadAllEntitySummaries(projectPath)
  options.onProgress?.({ stage: "loading", completed: 1, total: 1 })
  if (summaries.length < 2) return []
  const notDup = await loadNotDuplicates(projectPath)
  const llm = buildDedupLlmCall(
    { ...llmConfig, streamingEnabled: false },
    DEDUP_DETECTION_MAX_TOKENS,
  )
  const embeddingConfig = await loadEmbeddingConfig()

  const embeddingEndpoint =
    typeof embeddingConfig?.endpoint === "string" ? embeddingConfig.endpoint.trim() : ""
  if (embeddingConfig?.enabled && embeddingEndpoint) {
    try {
      return await detectDuplicateGroupsWithEmbeddingPrefilter(
        summaries,
        embeddingConfig,
        llm,
        {
          signal: options.signal,
          notDuplicates: notDup,
          onProgress: options.onProgress,
        },
      )
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) throw err
      if (summaries.length > DEDUP_EMPTY_PREFILTER_FULL_SCAN_LIMIT && isEmbeddingCoverageError(err)) {
        console.warn("[dedup] embedding prefilter coverage too low; skipping full fallback for large wiki:", err)
        return []
      }
      console.warn("[dedup] embedding prefilter failed; falling back to full LLM scan:", err)
    }
  }

  return detectDuplicateGroupsInBoundedBatches(summaries, llm, {
    signal: options.signal,
    notDuplicates: notDup,
    onProgress: options.onProgress,
  })
}

/** @internal Exported for unit tests only. */
export function boundedDetectorBatches<T>(ordered: T[]): T[][] {
  if (ordered.length <= DEDUP_DETECTOR_BATCH_SUMMARIES) return [ordered]
  const stride = DEDUP_DETECTOR_BATCH_SUMMARIES - DEDUP_FALLBACK_BATCH_OVERLAP
  const batches: T[][] = []
  for (let start = 0; start < ordered.length; start += stride) {
    const batch = ordered.slice(start, start + DEDUP_DETECTOR_BATCH_SUMMARIES)
    if (batch.length < 2) break
    batches.push(batch)
    if (start + DEDUP_DETECTOR_BATCH_SUMMARIES >= ordered.length) break
  }
  return batches
}

/** Asks the model about each batch of pages in turn, reports progress, and stops when the scan is cancelled. */
async function detectBatchesWithProgress(
  batches: EntitySummary[][],
  llm: DedupLlmCall,
  options: ScanOptions,
): Promise<DuplicateGroup[]> {
  const total = Math.max(1, batches.length)
  const groups: DuplicateGroup[] = []
  options.onProgress?.({ stage: "scanning", completed: 0, total })
  for (const [index, batch] of batches.entries()) {
    if (options.signal?.aborted) throw new Error("Duplicate scan cancelled")
    try {
      groups.push(...await detectDuplicateGroups(batch, llm, options))
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw error
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Duplicate scan failed in batch ${index + 1}/${total}: ${reason}`)
    }
    options.onProgress?.({ stage: "scanning", completed: index + 1, total })
  }
  return groups
}

/** Sorts all pages by title and asks the model about them in overlapping batches of limited size. */
async function detectDuplicateGroupsInBoundedBatches(
  summaries: EntitySummary[],
  llm: DedupLlmCall,
  options: ScanOptions,
): Promise<DuplicateGroup[]> {
  // Keep likely aliases adjacent while bounding every LLM request. A small
  // overlap prevents a duplicate pair at a batch boundary from being split.
  const ordered = [...summaries].sort((left, right) =>
    `${left.title}\u0000${left.slug}`.localeCompare(`${right.title}\u0000${right.slug}`),
  )
  const batches = boundedDetectorBatches(ordered)
  return uniqueDuplicateGroups(await detectBatchesWithProgress(batches, llm, options))
}

/** Uses embeddings to find pairs of similar pages, drops pairs the user marked as not duplicates, and asks the model only about the remaining clusters. */
async function detectDuplicateGroupsWithEmbeddingPrefilter(
  summaries: EntitySummary[],
  embeddingConfig: EmbeddingConfig,
  llm: DedupLlmCall,
  options: ScanOptions,
): Promise<DuplicateGroup[]> {
  const pages = summaries.map(summaryToEmbeddingPage)
  options.onProgress?.({ stage: "embedding", completed: 0, total: pages.length })
  const pairs = await candidatePairs(pages, embeddingConfig, {
    topK: DEDUP_PREFILTER_TOP_K,
    threshold: DEDUP_PREFILTER_THRESHOLD,
    maxPages: DEDUP_PREFILTER_MAX_PAGES,
    signal: options.signal,
    onProgress: (completed, total) => {
      options.onProgress?.({ stage: "embedding", completed, total })
    },
  })
  options.onProgress?.({
    stage: "embedding",
    completed: pages.length,
    total: pages.length,
  })
  if (pairs.length === 0) {
    // Preserve recall for small/medium wikis: a weak or non-multilingual
    // embedder can miss exactly the cross-language aliases the LLM detector
    // is meant to find. For large wikis, the old full scan is what caused
    // #359 hangs, so no candidates means no detector call.
    return summaries.length <= DEDUP_EMPTY_PREFILTER_FULL_SCAN_LIMIT
      ? detectDuplicateGroupsInBoundedBatches(summaries, llm, options)
      : []
  }

  const summaryByPath = new Map(summaries.map((s) => [s.path, s]))
  const filteredPairs = filterWhitelistedPairs(pairs, summaryByPath, options.notDuplicates ?? [])
  if (filteredPairs.length === 0) return []

  const pageIds = summaries.map((s) => s.path)
  const clusters = clusterByPairs(pageIds, filteredPairs)
  if (clusters.length === 0) return []

  const batches = batchCandidateClusters(clusters, summaryByPath)
  return uniqueDuplicateGroups(await detectBatchesWithProgress(batches, llm, options))
}

/** Turns a page summary into the input the embedding step expects, with the page path as id. */
function summaryToEmbeddingPage(summary: EntitySummary): DedupEmbeddingPage {
  return {
    id: summary.path,
    title: summary.title,
    body: summary.description ?? "",
    tags: summary.tags,
  }
}

/** Packs clusters of candidate pages into batches for the model, keeping each cluster whole where it fits and skipping clusters with fewer than two known pages. */
function batchCandidateClusters(
  clusters: string[][],
  summaryByPath: Map<string, EntitySummary>,
): EntitySummary[][] {
  const batches: EntitySummary[][] = []
  let current: EntitySummary[] = []

  for (const cluster of clusters) {
    const summaries = cluster
      .map((pageId) => summaryByPath.get(pageId))
      .filter((summary): summary is EntitySummary => !!summary)
    if (summaries.length < 2) continue

    if (
      current.length > 0
      && current.length + summaries.length > DEDUP_DETECTOR_BATCH_SUMMARIES
    ) {
      batches.push(current)
      current = []
    }

    current.push(...summaries)

    if (current.length >= DEDUP_DETECTOR_BATCH_SUMMARIES) {
      batches.push(current)
      current = []
    }
  }

  if (current.length > 0) batches.push(current)
  return batches
}

/** Removes groups that contain the same pages as an earlier group, ignoring order and letter case. */
function uniqueDuplicateGroups(groups: DuplicateGroup[]): DuplicateGroup[] {
  const seen = new Set<string>()
  const out: DuplicateGroup[] = []
  for (const group of groups) {
    const key = group.slugs.map((slug) => slug.toLowerCase()).sort().join("\t")
    if (seen.has(key)) continue
    seen.add(key)
    out.push(group)
  }
  return out
}

/** Drops candidate pairs that the user already marked as not duplicates. */
function filterWhitelistedPairs(
  pairs: CandidatePair[],
  summaryByPath: Map<string, EntitySummary>,
  notDuplicates: string[][],
): CandidatePair[] {
  if (notDuplicates.length === 0) return pairs
  const notDupSet = new Set(notDuplicates.map(normalizeSlugGroupKey))
  return pairs.filter(([a, b]) => {
    const left = summaryByPath.get(a)?.slug
    const right = summaryByPath.get(b)?.slug
    if (!left || !right) return true
    return !notDupSet.has(normalizeSlugGroupKey([left, right]))
  })
}

/** Builds a key for a group of page names that does not depend on order or letter case. */
function normalizeSlugGroupKey(slugs: readonly string[]): string {
  return slugs.map((slug) => slug.toLowerCase()).sort().join("\t")
}

/** Tells whether an error means the scan was cancelled. */
function isAbortError(err: unknown): boolean {
  return err instanceof DuplicatePrefilterCancelledError
    || (err instanceof Error && err.name === "AbortError")
}

/** Tells whether an error says that too few pages could be embedded. */
function isEmbeddingCoverageError(err: unknown): boolean {
  return err instanceof Error
    && /could not embed enough pages|embedded only \d+\/\d+ pages/i.test(err.message)
}

/**
 * Stage 3 + persistence: execute one user-confirmed merge.
 *
 * Steps:
 *   1. Load each group page's full content + every other wiki page
 *   2. Run mergeDuplicateGroup (LLM body merge + frontmatter
 *      union + cross-reference rewrites)
 *   3. Snapshot every touched file to .llm-wiki/page-history/
 *      dedup-<timestamp>/
 *   4. Write canonical content
 *   5. Apply cross-reference rewrites
 *   6. Delete merged-away files
 *   7. Apply index.md rewrite (separate pass — index isn't in
 *      otherWikiPages because removing references is a different
 *      operation than slug-rewriting them)
 */
export async function executeMerge(
  projectPath: string,
  group: DuplicateGroup,
  canonicalSlug: string,
  llmConfig: LlmConfig,
  options: { signal?: AbortSignal } = {},
): Promise<MergeResult> {
  const pp = normalizePath(projectPath)

  // 1. Resolve each group slug to its actual on-disk path + content
  const allPages = await loadAllWikiPages(pp)
  const pathBySlug = new Map<string, string>()
  for (const p of allPages) {
    const base = p.path.split("/").pop() ?? ""
    if (base.endsWith(".md")) {
      pathBySlug.set(base.slice(0, -3), p.path)
    }
  }
  const groupPages: { slug: string; path: string; content: string }[] = []
  for (const slug of group.slugs) {
    const relPath = pathBySlug.get(slug)
    if (!relPath) {
      throw new Error(
        `Slug "${slug}" not found on disk — was the page deleted between detection and merge?`,
      )
    }
    const page = allPages.find((p) => p.path === relPath)
    if (!page) {
      throw new Error(`Internal: page lookup miss for ${relPath}`)
    }
    groupPages.push({ slug, path: relPath, content: page.content })
  }

  const groupPaths = new Set(groupPages.map((p) => p.path))
  const otherPages = allPages.filter((p) => !groupPaths.has(p.path))

  // Merge rewrites a COMPLETE page that gets written to disk, so it gets
  // the generous merge budget — never the small detection cap, which
  // would truncate the canonical content.
  const llm = buildDedupLlmCall(llmConfig, DEDUP_MERGE_MAX_TOKENS)
  const result = await mergeDuplicateGroup(
    {
      group: groupPages,
      canonicalSlug,
      otherWikiPages: otherPages,
    },
    llm,
    { signal: options.signal },
  )

  // 2. Snapshot backup before any writes. If a write fails partway
  //    through, the user has the pre-merge state intact in
  //    .llm-wiki/page-history/.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backupDir = `${pp}/.llm-wiki/page-history/dedup-${stamp}`
  for (const b of result.backup) {
    const sanitized = b.path.replace(/[/\\]/g, "_")
    await writeFile(`${backupDir}/${sanitized}`, b.content)
  }

  // 3. Write canonical, with the owned sections of every merged page (the model may drop them).
  const readByPath = new Map(allPages.map((p) => [p.path, p.content]))
  const canonicalRead = readByPath.get(result.canonicalPath) ?? null
  const carried = carryOwnedSections(
    result.canonicalContent,
    groupPages.map((p) => p.content),
  )
  result.canonicalContent = carried.content
  await basedOn(canonicalRead, () => writeFile(`${pp}/${result.canonicalPath}`, carried.content))

  // 4. Apply rewrites
  for (const r of result.rewrites) {
    await basedOn(readByPath.get(r.path) ?? null, () => writeFile(`${pp}/${r.path}`, r.newContent))
  }

  // 5. Delete merged-away pages and move their change records to the canonical page.
  for (const dead of result.pagesToDelete) {
    try {
      await deleteFile(`${pp}/${dead}`)
      await moveChangeRecords(pp, dead, result.canonicalPath, "merge")
    } catch (err) {
      // Surface as a warning — backup is still safe.
      console.warn(`[dedup] failed to delete ${dead}: ${err}`)
    }
  }

  if (carried.clashes.length > 0) {
    const title = `Merged pages had different versions of ${carried.clashes.map((c) => c.key).join(", ")}`
    await reviews().apply(pp, [
      {
        kind: "add",
        items: [
          {
            type: "discussion",
            title,
            description: [
              `The duplicate merge into ${result.canonicalPath} kept one version of each section. The other versions were:`,
              ...carried.clashes.map((c) => `\n${c.key}:\n${c.dropped}`),
            ].join("\n"),
            affectedPages: [result.canonicalPath],
            options: [{ label: "Keep merged page", action: "dismiss" }],
          },
        ],
      },
    ])
  }

  // 6. Rewrite index.md to drop merged-away entries.
  const indexPath = `${pp}/wiki/index.md`
  const indexEntry = allPages.find((p) => p.path === "wiki/index.md")
  if (indexEntry) {
    const removed = new Set(
      group.slugs.filter((s) => s !== canonicalSlug),
    )
    const rewritten = rewriteIndexMd(indexEntry.content, removed)
    if (rewritten !== indexEntry.content) {
      await basedOn(indexEntry.content, () => writeFile(indexPath, rewritten))
    }
  }

  return result
}
