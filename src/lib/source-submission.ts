/**
 * Source submission & importer sync engine (sections 10.3 and 14):
 * - Stable source IDs map deterministically to the same file path across runs.
 * - Unchanged sources are skipped at zero write and model cost.
 * - Checkpoints are saved only after accepted records are safely stored.
 * - Deletions honor cursor vs full-listing safety rules and hold back large bulk removals.
 */
import { createDirectory, fileExists, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { invoke } from "@/commands/host"
import { withWriteAuthor } from "@/commands/write-context"
import { loadAliasCatalog, matchAliasCatalogForText } from "@/lib/alias-catalog"
import {
  enqueueInactiveProjectBatch,
  getQueue,
  getQueueProjectId,
} from "@/lib/ingest-queue"
import { normalizePath } from "@/lib/path-utils"
import { contentVersionHex, type DataClass } from "@/lib/platform-services"
import { ensureProjectId } from "@/lib/project-identity"
import { isSourceExcluded, loadSourceExclusions } from "@/lib/source-exclusions"
import {
  sourceIdentityForPath,
  sourceSummarySlugFromIdentity,
} from "@/lib/source-identity"
import {
  deleteSourceFiles,
  folderContextForSourcePath,
} from "@/lib/source-lifecycle"
import { isRecord } from "@/rpc/params"

const MAX_RECOMMENDED_CHARS = 30_000
const LARGE_DELETE_SHARE = 0.1
const MIN_ITEMS_FOR_HOLD = 5

export interface SourceSubmissionRecord {
  id: string
  title: string
  content: string
  date?: string
  /** Optional relative path inside `raw/sources/`, e.g. `"mail/2026-11/mail-budget.md"`. */
  relativePath?: string
  dataClass?: DataClass
  tags?: string[]
  people?: string[]
  projects?: string[]
}

export interface SourceReceipt {
  id: string
  path: string
  status: "accepted" | "unchanged" | "waiting-for-project" | "rejected"
  reason?: string
  sizeWarning?: string
}

export interface SourceBatchResult {
  receipts: SourceReceipt[]
  checkpoint?: string
  deletedPaths: string[]
  heldDeletions: string[]
  warnings: string[]
}

export interface SourceStatusResult {
  path: string
  accepted: boolean
  queueStatus: "none" | "pending" | "processing" | "failed" | "cancelled" | "done"
  processed: boolean
  searchable: boolean
}

interface StoredImporterState {
  checkpoint?: string
  items: Record<string, { relativePath: string; contentHash: string }>
}

/** Where an importer's saved state is kept, with unsafe characters in its id replaced. */
function importerStatePath(projectPath: string, importerId: string): string {
  const safeId = importerId.replace(/[^a-zA-Z0-9._-]/g, "_")
  return `${normalizePath(projectPath)}/.llm-wiki/importers/${safeId}.json`
}

/** Reads an importer's checkpoint and the file and fingerprint of each source; empty when there is no usable file. */
async function loadImporterState(projectPath: string, importerId: string): Promise<StoredImporterState> {
  try {
    const text = await readFile(importerStatePath(projectPath, importerId))
    const raw: unknown = JSON.parse(text)
    if (!isRecord(raw)) return { items: {} }
    const items: StoredImporterState["items"] = {}
    if (isRecord(raw.items)) {
      for (const [id, entry] of Object.entries(raw.items)) {
        if (
          isRecord(entry) &&
          typeof entry.relativePath === "string" &&
          typeof entry.contentHash === "string"
        ) {
          items[id] = {
            relativePath: entry.relativePath,
            contentHash: entry.contentHash,
          }
        }
      }
    }
    return {
      checkpoint: typeof raw.checkpoint === "string" ? raw.checkpoint : undefined,
      items,
    }
  } catch {
    return { items: {} }
  }
}

/** Writes an importer's state in one step, creating its folder first. */
async function saveImporterState(
  projectPath: string,
  importerId: string,
  state: StoredImporterState,
): Promise<void> {
  const file = importerStatePath(projectPath, importerId)
  const dir = file.split("/").slice(0, -1).join("/")
  await createDirectory(dir)
  await writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
}

/** Lower-case letters and digits joined by dashes, at most 48 characters; "item" when nothing is left. */
function slugifySegment(value: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  return s || "item"
}

/**
 * The file path for a new source: `raw/sources/<importer>/` with the date, a short title and a short hash
 * of the id, so two sources with the same title get different files.
 */
async function defaultSourceRelPath(
  importerId: string,
  record: SourceSubmissionRecord,
): Promise<string> {
  const hash = (await contentVersionHex(record.id)).slice(0, 6)
  const datePart = record.date && /^\d{4}-\d{2}-\d{2}$/.test(record.date) ? `${record.date}-` : ""
  const slug = slugifySegment(record.title || record.id)
  const safeImporter = slugifySegment(importerId)
  return `raw/sources/${safeImporter}/${datePart}${slug}-${hash}.md`
}

/**
 * Checks a path an importer chose and places it under `raw/sources/` with a `.md` ending. Returns null for
 * paths that could escape the folder or reach `.llm-wiki`.
 */
function validateCustomSourceRelPath(relPath: string): string | null {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim()
  if (!norm || norm.split("/").some((p) => p === ".." || p === "" || p === ".llm-wiki")) {
    return null
  }
  const withPrefix = norm.startsWith("raw/sources/") ? norm : `raw/sources/${norm}`
  return withPrefix.toLowerCase().endsWith(".md") ? withPrefix : `${withPrefix}.md`
}

/** The source file text: front matter and a heading are added, unless the content already starts with front matter. */
function formatSourceMarkdown(importerId: string, record: SourceSubmissionRecord): string {
  const trimmed = record.content.trim()
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return `${trimmed}\n`
  }
  const lines = [
    "---",
    `source_id: "${record.id.replace(/"/g, '\\"')}"`,
    `importer: "${importerId.replace(/"/g, '\\"')}"`,
    `title: "${record.title.replace(/"/g, '\\"')}"`,
  ]
  if (record.date) lines.push(`date: ${record.date}`)
  if (record.dataClass) lines.push(`data_class: ${record.dataClass}`)
  if (record.tags && record.tags.length > 0) {
    lines.push(`tags: [${record.tags.map((t) => `"${t.replace(/"/g, '\\"')}"`).join(", ")}]`)
  }
  if (record.people && record.people.length > 0) {
    lines.push(`people: [${record.people.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(", ")}]`)
  }
  if (record.projects && record.projects.length > 0) {
    lines.push(`projects: [${record.projects.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(", ")}]`)
  }
  lines.push("---", "", `# ${record.title}`, "", trimmed, "")
  return lines.join("\n")
}

/**
 * Saves a batch of sources from an importer, skips the unchanged and excluded ones, and queues the new
 * ones for ingest. It also removes sources deleted upstream, but holds back a large deletion until confirmed.
 */
export async function submitSourceBatch(options: {
  projectPath: string
  projectId?: string
  importerId: string
  /** Who writes the files; defaults to `plugin:<importerId>`. */
  author?: string
  runId?: string
  records: readonly SourceSubmissionRecord[]
  checkpoint?: string
  listingMode?: "cursor" | "full"
  completeListing?: boolean
  deletedIds?: readonly string[]
  /** Ids that still exist at the source but were not submitted, for example left out by triage; never deleted. */
  presentIds?: readonly string[]
  confirmLargeDelete?: boolean
}): Promise<SourceBatchResult> {
  const pp = normalizePath(options.projectPath)
  const projectId = options.projectId ?? (await ensureProjectId(pp))
  const author = options.author ?? `plugin:${options.importerId}`
  const state = await loadImporterState(pp, options.importerId)
  const [excludePatterns, aliasCatalog] = await Promise.all([
    loadSourceExclusions(pp),
    loadAliasCatalog(pp),
  ])
  const receipts: SourceReceipt[] = []
  const warnings: string[] = []
  const toEnqueue: Array<{ sourcePath: string; folderContext: string }> = []
  const seenIds = new Set<string>((options.presentIds ?? []).map((id) => id.trim()).filter(Boolean))
  const excludedDeleteIds: string[] = []
  const isActiveProject = getQueueProjectId() === projectId

  for (const rec of options.records) {
    const id = rec.id.trim()
    if (!id || !rec.title.trim()) {
      receipts.push({
        id: id || "<empty>",
        path: "",
        status: "rejected",
        reason: "Both source id and title are required",
      })
      continue
    }

    if (
      isSourceExcluded(excludePatterns, {
        id,
        title: rec.title,
        relativePath: rec.relativePath,
        contentHeader: rec.content.slice(0, 600),
      })
    ) {
      if (state.items[id]) excludedDeleteIds.push(id)
      receipts.push({
        id,
        path: rec.relativePath ?? "",
        status: "rejected",
        reason: "Excluded by .llm-wiki/exclude.txt",
      })
      continue
    }

    seenIds.add(id)

    const matchedProjects = matchAliasCatalogForText(
      aliasCatalog,
      `${rec.title}\n${rec.content.slice(0, 3_000)}`,
    )
    const enrichedRecord: SourceSubmissionRecord = matchedProjects.length > 0
      ? {
          ...rec,
          projects: Array.from(new Set([...(rec.projects ?? []), ...matchedProjects])),
        }
      : rec

    const known = state.items[id]
    let relPath: string
    if (enrichedRecord.relativePath) {
      const validated = validateCustomSourceRelPath(enrichedRecord.relativePath)
      if (!validated) {
        receipts.push({
          id,
          path: enrichedRecord.relativePath,
          status: "rejected",
          reason: `Unsafe source path "${enrichedRecord.relativePath}"`,
        })
        continue
      }
      if (known && known.relativePath !== validated) {
        receipts.push({
          id,
          path: validated,
          status: "rejected",
          reason: `Source id "${id}" is already bound to "${known.relativePath}"; file names for an id must stay stable`,
        })
        continue
      }
      relPath = validated
    } else if (known) {
      relPath = known.relativePath
    } else {
      relPath = await defaultSourceRelPath(options.importerId, enrichedRecord)
    }

    const markdown = formatSourceMarkdown(options.importerId, enrichedRecord)
    let sizeWarning: string | undefined
    if (markdown.length > MAX_RECOMMENDED_CHARS) {
      sizeWarning = `Source "${id}" is ${markdown.length} characters (recommended under ${MAX_RECOMMENDED_CHARS})`
      warnings.push(sizeWarning)
    }

    const nextHash = await contentVersionHex(markdown)
    const fullPath = `${pp}/${relPath}`
    const existsOnDisk = await fileExists(fullPath).catch(() => false)
    if (existsOnDisk && known?.contentHash === nextHash) {
      receipts.push({ id, path: relPath, status: "unchanged", sizeWarning })
      continue
    }
    if (existsOnDisk) {
      const diskContent = await readFile(fullPath).catch(() => "")
      if ((await contentVersionHex(diskContent)) === nextHash) {
        state.items[id] = { relativePath: relPath, contentHash: nextHash }
        receipts.push({ id, path: relPath, status: "unchanged", sizeWarning })
        continue
      }
    }

    const parentDir = fullPath.split("/").slice(0, -1).join("/")
    await createDirectory(parentDir)
    await withWriteAuthor(
      {
        author,
        reason: `Imported source "${rec.title}" (${id})`,
        run: options.runId,
      },
      () => writeFile(fullPath, markdown),
    )

    state.items[id] = { relativePath: relPath, contentHash: nextHash }
    toEnqueue.push({
      sourcePath: fullPath,
      folderContext: folderContextForSourcePath(relPath),
    })
    receipts.push({
      id,
      path: relPath,
      status: isActiveProject ? "accepted" : "waiting-for-project",
      sizeWarning,
    })
  }

  // Handle deletions according to section 14.3 safety rules + exclusions pruning.
  if (excludePatterns.length > 0) {
    for (const [id, entry] of Object.entries(state.items)) {
      if (
        !excludedDeleteIds.includes(id) &&
        isSourceExcluded(excludePatterns, { id, relativePath: entry.relativePath })
      ) {
        excludedDeleteIds.push(id)
      }
    }
  }

  const listingMode = options.listingMode ?? "cursor"
  let candidateDeleteIds: string[] = [...excludedDeleteIds]
  if (listingMode === "cursor") {
    for (const id of options.deletedIds ?? []) {
      if (state.items[id] && !candidateDeleteIds.includes(id)) candidateDeleteIds.push(id)
    }
  } else if (listingMode === "full" && options.completeListing === true) {
    for (const id of Object.keys(state.items)) {
      if (!seenIds.has(id) && !candidateDeleteIds.includes(id)) candidateDeleteIds.push(id)
    }
  }

  const deletedPaths: string[] = []
  const heldDeletions: string[] = []
  const totalKnown = Object.keys(state.items).length

  if (candidateDeleteIds.length > 0) {
    const share = totalKnown > 0 ? candidateDeleteIds.length / totalKnown : 0
    if (
      listingMode === "full" &&
      totalKnown >= MIN_ITEMS_FOR_HOLD &&
      share > LARGE_DELETE_SHARE &&
      !options.confirmLargeDelete
    ) {
      for (const id of candidateDeleteIds) {
        const entry = state.items[id]
        if (entry) heldDeletions.push(entry.relativePath)
      }
      warnings.push(
        `Held back ${heldDeletions.length} deletion(s) (>10% of ${totalKnown} imported items); confirm before deleting`,
      )
    } else {
      const fullPathsToRemove: string[] = []
      for (const id of candidateDeleteIds) {
        const entry = state.items[id]
        if (!entry) continue
        fullPathsToRemove.push(`${pp}/${entry.relativePath}`)
        deletedPaths.push(entry.relativePath)
        delete state.items[id]
      }
      if (fullPathsToRemove.length > 0) {
        await withWriteAuthor(
          {
            author,
            reason: `Removed ${fullPathsToRemove.length} deleted source(s) from upstream`,
            run: options.runId,
          },
          () => deleteSourceFiles(pp, fullPathsToRemove, { logReason: "importer-sync-delete" }),
        )
      }
    }
  }

  if (options.checkpoint !== undefined) {
    state.checkpoint = options.checkpoint
  }
  await saveImporterState(pp, options.importerId, state)

  if (toEnqueue.length > 0) {
    await enqueueInactiveProjectBatch(projectId, pp, toEnqueue)
  }

  return {
    receipts,
    checkpoint: state.checkpoint,
    deletedPaths,
    heldDeletions,
    warnings,
  }
}

/**
 * How far a source has got: saved, its place in the ingest queue, whether its summary page exists, and
 * whether search can find it. Throws for an unsafe path.
 */
export async function getSourceSubmissionStatus(options: {
  projectPath: string
  pathOrId: string
  importerId?: string
}): Promise<SourceStatusResult> {
  const pp = normalizePath(options.projectPath)
  let relPath = options.pathOrId.replace(/\\/g, "/").replace(/^\/+/, "").trim()

  if (options.importerId && !relPath.startsWith("raw/")) {
    const state = await loadImporterState(pp, options.importerId)
    const entry = state.items[options.pathOrId]
    if (entry) relPath = entry.relativePath
  }
  if (!relPath.startsWith("raw/")) {
    relPath = `raw/sources/${relPath}`
  }
  if (relPath.split("/").some((p) => p === ".." || p === "" || p === ".llm-wiki")) {
    throw new Error(`Unsafe source path "${options.pathOrId}"`)
  }

  const fullSourcePath = `${pp}/${relPath}`
  const accepted = await fileExists(fullSourcePath).catch(() => false)

  const queueTask = getQueue().find(
    (t) =>
      normalizePath(t.sourcePath) === relPath ||
      normalizePath(t.sourcePath) === fullSourcePath,
  )
  const queueStatus: SourceStatusResult["queueStatus"] = queueTask ? queueTask.status : "none"

  const identity = sourceIdentityForPath(pp, fullSourcePath)
  const summarySlug = sourceSummarySlugFromIdentity(identity)
  const summaryPath = `${pp}/wiki/sources/${summarySlug}.md`
  const processed = await fileExists(summaryPath).catch(() => false)

  const chunks = await Promise.resolve(
    invoke<number>("vector_count_chunks", { projectPath: pp }),
  ).catch(() => 0)
  const searchable = processed && chunks > 0

  return {
    path: relPath,
    accepted,
    queueStatus,
    processed,
    searchable,
  }
}
