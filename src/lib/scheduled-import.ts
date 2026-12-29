/**
 * The watched folder: on a timer, copies new and changed files from a folder outside the project into
 * raw/sources and queues them for import. Files that disappear from the folder have their sources removed,
 * unless so many vanish at once that the folder may just be unavailable; then the removal waits for the user.
 *
 * A small database in the project remembers each file's content hash, size and change time,
 * so unchanged files are skipped without reading them again.
 */
import {
  copyFile,
  fileExists,
  getFileMd5,
  getFileModifiedTime,
  getFileSize,
  listDirectory,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import type { FileNode, WikiProject } from "@/types/wiki"
import { withWriteAuthor } from "@/commands/write-context"
import { isAbsolutePath, normalizePath } from "@/lib/path-utils"
import type { ScheduledImportConfig, SourceFileFilters, SourceWatchConfig } from "@/stores/wiki-store"
import {
  loadScheduledImportConfig,
  loadSourceWatchConfig,
  getRecentProjects,
} from "@/lib/project-store"
import {
  isPathAllowedBySourceWatch,
  normalizeSourceFileFilters,
} from "@/lib/source-watch-config"
import {
  deleteSourceFile,
  enqueueSourceIngest,
  folderContextForSourcePath,
  isIngestableSourcePath,
} from "@/lib/source-lifecycle"
import { activity, ingestQueue, runs, settings, workspace, type RunsPort } from "@/ports"

interface ImportStat {
  size: number
  mtime: number
}

interface ImportDb {
  files: Record<string, string>
  /**
   * Size + mtime (ms) per source path. Lets a scan reuse the recorded content
   * hash for files that did not change instead of re-reading and re-hashing
   * every file on every run. Optional and additive: databases written by
   * older builds simply lack it and fall back to hashing once.
   */
  statCache?: Record<string, ImportStat>
  lastScan: number | null
}

interface ImportDbStore {
  version: 1
  /**
   * Kept as a map for backward compatibility with early scheduled-import
   * builds. The current UI supports one watched directory per project, so
   * saveImportDb intentionally writes only the active directory key.
   */
  directories: Record<string, ImportDb>
}

type ScanOptions = {
  runId?: number
  allowInactive?: boolean
  /** The folder's own filters; without them the saved ones are used. */
  filters?: SourceFileFilters
  sourceWatchConfig?: SourceWatchConfig
  /** The user confirmed that the files missing from the folder were deleted on purpose. */
  confirmRemovals?: boolean
}

export interface ScanResult {
  /** Sources whose files are gone from the folder, kept because the removal needs a confirmation. */
  heldRemovals: number
}

const NOTHING_HELD: ScanResult = { heldRemovals: 0 }

/** Without a confirmation, one scan may remove a few sources, or at most this share of them. */
const MAX_UNCONFIRMED_REMOVAL_SHARE = 0.1
const SMALL_REMOVAL_COUNT = 3

export type RemovalCheck = { allowed: true } | { allowed: false; reason: "folder-empty" | "too-many" }

/**
 * A scan that cannot see a file does not prove the file was deleted: a network drive or a sync
 * folder can look empty or half-filled for a while. Large removals wait for the user.
 */
export function checkScheduledImportRemovals(counts: {
  known: number
  removed: number
  seen: number
  confirmed?: boolean
}): RemovalCheck {
  if (counts.removed === 0 || counts.confirmed) return { allowed: true }
  if (counts.seen === 0) return { allowed: false, reason: "folder-empty" }
  if (counts.removed > SMALL_REMOVAL_COUNT && counts.removed > counts.known * MAX_UNCONFIRMED_REMOVAL_SHARE) {
    return { allowed: false, reason: "too-many" }
  }
  return { allowed: true }
}

const EMPTY_DB: ImportDb = {
  files: {},
  statCache: {},
  lastScan: null,
}

let scanTimer: ReturnType<typeof setInterval> | null = null
let scanning = false
let activeRunId = 0
const managedPathWarningKeys = new Set<string>()

const DB_PATH = ".llm-wiki/scheduled-import-db.json"
const LEGACY_DB_DIR = ".llm-wiki-imported"
const SCHEDULED_IMPORT_DIR = "scheduled-import"
const MAX_SCHEDULED_IMPORT_BYTES = 100 * 1024 * 1024
const SCHEDULED_IMPORT_CONFIG_EXTENSIONS = new Set(["json", "yaml", "yml", "xml"])
const RESERVED_WINDOWS_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
])

/** Returns a new, empty import database. */
function emptyStore(): ImportDbStore {
  return { version: 1, directories: {} }
}

/** Returns the path of the project's import database file. */
function dbFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${DB_PATH}`
}

/** Puts a path in the form used as a database key, lowercased for Windows paths. */
function dbDirectoryKey(importPath: string): string {
  return caseFoldPath(normalizePath(importPath))
}

// Windows drive-letter and UNC paths are case-insensitive; fold them for
// comparison purposes only (never for the paths actually written to disk).
function caseFoldPath(normalized: string): string {
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized
}

/** Copies a folder's import records, so changes to the copy do not affect the original. */
function cloneDb(db: ImportDb): ImportDb {
  return {
    files: { ...db.files },
    statCache: { ...(db.statCache ?? {}) },
    lastScan: db.lastScan,
  }
}

/** Tells whether the path is the parent folder itself or lies inside it. */
function isPathInside(path: string, parent: string): boolean {
  const normalizedPath = dbDirectoryKey(path)
  const normalizedParent = dbDirectoryKey(parent).replace(/\/+$/, "")
  return (
    normalizedPath === normalizedParent ||
    normalizedPath.startsWith(`${normalizedParent}/`)
  )
}

/** Joins the project folder and a relative path. */
function projectSubpath(projectPath: string, relPath: string): string {
  return `${normalizePath(projectPath)}/${relPath}`
}

/** Tells whether the watched folder overlaps the project itself, such as its raw, wiki or .llm-wiki folder. Such a folder is not allowed, because the app would import its own files. */
export function isProjectManagedScheduledImportPath(
  projectPath: string,
  importPath: string,
): boolean {
  const project = normalizePath(projectPath).replace(/\/+$/, "")
  const root = normalizePath(importPath).replace(/\/+$/, "")
  return (
    root === project ||
    isPathInside(project, root) ||
    isPathInside(root, projectSubpath(project, "raw")) ||
    isPathInside(root, projectSubpath(project, "raw/sources")) ||
    isPathInside(root, projectSubpath(project, "wiki")) ||
    isPathInside(root, projectSubpath(project, ".llm-wiki"))
  )
}

/** Tells the user once per project and folder that the watched folder was skipped because it overlaps the project. */
function notifyManagedScheduledImportPath(project: WikiProject, importRoot: string): void {
  const key = `${project.id}:${normalizePath(importRoot)}`
  if (managedPathWarningKeys.has(key)) return
  managedPathWarningKeys.add(key)
  activity().addItem({
    type: "ingest",
    title: "Scheduled import skipped",
    status: "error",
    detail: `Scheduled import path is inside or contains the current LLM Wiki project: ${importRoot}. Choose an external folder; project sources are handled by source folder monitoring.`,
    filesWritten: [],
  })
}

/** Tells the user once that missing files were not removed from the wiki, and why, so they can confirm the removal. */
function notifyHeldScheduledImportRemovals(
  project: WikiProject,
  importRoot: string,
  count: number,
  reason: "folder-empty" | "too-many",
): void {
  const key = `${project.id}:${normalizePath(importRoot)}:held:${count}`
  if (managedPathWarningKeys.has(key)) return
  managedPathWarningKeys.add(key)
  const why = reason === "folder-empty"
    ? "the folder looks empty, which also happens when a network drive or a sync folder is not available"
    : "that is more than one in ten of the imported files at once"
  activity().addItem({
    type: "ingest",
    title: "Scheduled import: sources kept",
    status: "error",
    detail: `${count} files that were imported before are missing from the watched folder ${importRoot}. Their sources and wiki pages were not removed, because ${why}. If you deleted the files on purpose, open Settings, Scheduled import, and click Scan Now to confirm.`,
    filesWritten: [],
  })
}

/** Makes a short code from a text that is always the same for the same text, used to keep renamed file names apart. */
function stableSuffix(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 6)
}

/** Makes one part of a path safe on Windows: replaces forbidden characters, drops trailing dots and spaces, and avoids reserved names such as CON. */
function sanitizePathSegment(segment: string): string {
  let value = segment
    .replace(/[<>:"|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()

  if (!value) {
    value = "_"
  }

  const stem = value.split(".")[0]?.toLowerCase() ?? value.toLowerCase()
  if (RESERVED_WINDOWS_NAMES.has(stem)) {
    value = `_${value}`
  }

  return value
}

/** Adds a suffix to a file name, before its extension if it has one. */
function appendSuffixToFileName(fileName: string, suffix: string): string {
  const dot = fileName.lastIndexOf(".")
  if (dot > 0) {
    return `${fileName.slice(0, dot)}-${suffix}${fileName.slice(dot)}`
  }
  return `${fileName}-${suffix}`
}

/** Makes a relative path safe to write: drops . and .. parts and cleans each part. If cleaning changed it, a code is added so two names cannot end up the same. */
function safeRelativePath(path: string): string {
  const normalized = normalizePath(path)
  const parts = normalized
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
  const safeParts = parts.map(sanitizePathSegment)

  if (safeParts.length === 0) {
    return "_"
  }

  const safePath = safeParts.join("/")
  if (safePath !== parts.join("/")) {
    const last = safeParts[safeParts.length - 1]
    safeParts[safeParts.length - 1] = appendSuffixToFileName(last, stableSuffix(normalized))
  }
  return safeParts.join("/")
}

/** Tells whether the path lies in a folder the app keeps for itself, such as .llm-wiki. */
export function isScheduledImportInternalPath(path: string): boolean {
  const parts = normalizePath(path).split("/")
  return parts.includes(LEGACY_DB_DIR) || parts.includes(".llm-wiki")
}

/** Tells whether a file in the watched folder must not be imported: app folders, the wiki, the source cache and hidden files. */
export function shouldSkipScheduledImportFile(
  projectPath: string,
  filePath: string,
): boolean {
  const path = normalizePath(filePath)
  const project = normalizePath(projectPath)

  if (isScheduledImportInternalPath(path)) {
    return true
  }

  if (isPathInside(path, projectSubpath(project, "wiki"))) {
    return true
  }

  if (isPathInside(path, projectSubpath(project, "raw/sources/.cache"))) {
    return true
  }

  const name = path.split("/").pop() ?? ""
  return name.startsWith(".")
}

/** Tells whether the file has an extension of a settings file that the watched folder skips. */
export function shouldSkipScheduledImportConfigFile(path: string): boolean {
  const name = normalizePath(path).split("/").pop() ?? ""
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : ""
  return Boolean(ext && SCHEDULED_IMPORT_CONFIG_EXTENSIONS.has(ext))
}

/** Turns the configured folder into a full path; a relative path counts from the project folder and an empty one means raw/sources. */
export function resolveImportPath(projectPath: string, configPath: string): string {
  const path = normalizePath(configPath || "raw/sources")
  if (isAbsolutePath(path)) {
    return path
  }
  return `${normalizePath(projectPath)}/${path}`
}

/** Returns where a watched file is copied: its path inside the watched folder, made safe, under the scheduled import folder in raw/sources. */
export function scheduledImportDestinationForFile(
  projectPath: string,
  importPath: string,
  file: Pick<FileNode, "path" | "name">,
): string {
  const project = normalizePath(projectPath)
  const source = normalizePath(file.path)
  const sourcesRoot = projectSubpath(project, "raw/sources")

  if (isPathInside(source, sourcesRoot)) {
    return source
  }

  const importRoot = normalizePath(importPath).replace(/\/+$/, "")
  const sourceKey = caseFoldPath(source)
  const importRootKey = caseFoldPath(importRoot)
  const relative =
    sourceKey === importRootKey || !sourceKey.startsWith(`${importRootKey}/`)
      ? file.name
      : source.slice(importRoot.length + 1)

  return `${sourcesRoot}/${SCHEDULED_IMPORT_DIR}/${safeRelativePath(relative)}`
}

/** Returns all files in a file tree, including those in subfolders. */
function collectFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (!node.is_dir) {
      files.push(node)
    } else if (node.children) {
      files.push(...collectFiles(node.children))
    }
  }
  return files
}

/** Returns the copy's path for a file recorded in the database, which may no longer exist in the folder. */
function scheduledImportDestinationForSourceKey(
  projectPath: string,
  importPath: string,
  sourceKey: string,
): string {
  const name = normalizePath(sourceKey).split("/").pop() ?? "_"
  return scheduledImportDestinationForFile(projectPath, importPath, {
    name,
    path: sourceKey,
  })
}

/** Removes the copies and wiki pages of files that left the watched folder. A failed removal keeps its record, so the next scan tries again. Returns whether anything was removed. */
async function cleanupRemovedScheduledImports(
  project: WikiProject,
  importRoot: string,
  db: ImportDb,
  removedKeys: string[],
  nextDb: ImportDb,
): Promise<boolean> {
  if (removedKeys.length === 0) return false

  const destinations = removedKeys.map((key) => ({
    key,
    path: scheduledImportDestinationForSourceKey(project.path, importRoot, key),
  }))
  await ingestQueue().discardTasksForSources(destinations.map((entry) => entry.path))

  let changed = false
  for (const destination of destinations) {
    try {
      const exists = await fileExists(destination.path)
      await deleteSourceFile(project.path, destination.path, {
        fileAlreadyDeleted: !exists,
        logReason: "scheduled import source removed or excluded",
      })
      changed = true
    } catch (err) {
      // Preserve the old record so a later scan retries cleanup rather than
      // silently forgetting a stale mirror or its generated wiki pages.
      nextDb.files[destination.key] = db.files[destination.key]
      console.warn(
        `[scheduled-import] failed to clean removed source ${destination.path}:`,
        err,
      )
    }
  }
  return changed
}

/** Reads the import database. A missing or damaged file gives an empty database. */
async function loadDbStore(projectPath: string): Promise<ImportDbStore> {
  const path = dbFilePath(projectPath)
  try {
    if (!(await fileExists(path))) {
      return emptyStore()
    }
    const content = await readFile(path)
    const parsed = JSON.parse(content) as Partial<ImportDbStore>
    if (!parsed.directories || typeof parsed.directories !== "object") {
      return emptyStore()
    }
    return {
      version: 1,
      directories: parsed.directories as Record<string, ImportDb>,
    }
  } catch (err) {
    console.warn("Failed to load scheduled import database:", err)
    return emptyStore()
  }
}

/** Returns the records for one watched folder, with keys put in today's form so records from older versions still match. */
async function loadImportDb(
  projectPath: string,
  importPath: string,
): Promise<ImportDb> {
  const store = await loadDbStore(projectPath)
  const directoryKey = dbDirectoryKey(importPath)
  const db = store.directories[directoryKey] ??
    Object.entries(store.directories).find(
      ([storedKey]) => dbDirectoryKey(storedKey) === directoryKey,
    )?.[1]
  if (!db) return cloneDb(EMPTY_DB)

  // Older builds persisted Windows directory and file keys with their
  // observed casing. Normalize both levels while loading so upgrading does
  // not make the first scan treat every unchanged file as new.
  return {
    files: Object.fromEntries(
      Object.entries(db.files).map(([path, md5]) => [dbDirectoryKey(path), md5]),
    ),
    statCache: Object.fromEntries(
      Object.entries(db.statCache ?? {}).map(([path, stat]) => [dbDirectoryKey(path), stat]),
    ),
    lastScan: db.lastScan,
  }
}

/** Saves the records of the watched folder. Only this folder is kept, because a project has one watched folder. */
async function saveImportDb(
  projectPath: string,
  importPath: string,
  db: ImportDb,
): Promise<void> {
  const store: ImportDbStore = {
    version: 1,
    directories: {
      [dbDirectoryKey(importPath)]: cloneDb(db),
    },
  }
  await writeFileAtomic(dbFilePath(projectPath), JSON.stringify(store, null, 2))
}

/** Tells whether this project is the one open in the app. */
function isCurrentProject(projectId: string): boolean {
  return settings().project?.id === projectId
}

/** Tells whether a scan should go on: the project is still open (unless other projects are allowed) and the timer was not restarted since. */
function isCurrentRun(
  projectId: string,
  runId?: number,
  allowInactive = false,
): boolean {
  return (allowInactive || isCurrentProject(projectId)) &&
    (runId === undefined || runId === activeRunId)
}

/** Tells whether the watched folder should be scanned now: it is turned on and its interval has passed since the last scan. */
export function isScheduledImportDue(
  config: ScheduledImportConfig,
  now = Date.now(),
): boolean {
  if (!config.enabled || !config.path || config.interval <= 0) return false
  if (!config.lastScan) return true
  const intervalMs = Math.max(1, Math.min(1440, config.interval)) * 60 * 1000
  return now - config.lastScan >= intervalMs
}

/** Scans the watched folder and imports its changes, with every write recorded as made by the watched-folder maintenance. */
export function scanAndImport(
  project: WikiProject,
  importPath: string,
  options: ScanOptions = {},
): Promise<ScanResult> {
  return withWriteAuthor(
    { author: "maintenance:watched-folder", activity: "scheduled-import", reason: `Files changed in the watched folder ${importPath}` },
    () => scanAndImportAsAuthor(project, importPath, options),
  )
}

/** Does the scan: copies new and changed files, queues them for import, and removes or holds back files that disappeared. Only one scan runs at a time. */
async function scanAndImportAsAuthor(
  project: WikiProject,
  importPath: string,
  options: ScanOptions,
): Promise<ScanResult> {
  if (!importPath) return NOTHING_HELD

  const projectPath = normalizePath(project.path)
  const importRoot = resolveImportPath(projectPath, importPath)
  if (isProjectManagedScheduledImportPath(projectPath, importRoot)) {
    console.warn(
      `[scheduled-import] skipped self-referential path "${importRoot}". Use source folder monitoring for project sources instead.`,
    )
    if (isCurrentProject(project.id)) {
      notifyManagedScheduledImportPath(project, importRoot)
    }
    return NOTHING_HELD
  }

  if (scanning) return NOTHING_HELD

  scanning = true
  let heldRemovals = 0
  const run = runs().start({
    activity: "scheduled-import",
    projectPath,
    trigger: options.confirmRemovals ? "confirmed by you" : options.runId === undefined ? "manual" : "timer",
    step: `Scanning ${importRoot}`,
  })
  let runFinished = false
  const finishRun = (finish: Parameters<RunsPort["finish"]>[1]) => {
    runFinished = true
    runs().finish(run, finish)
  }

  try {
    if (!isCurrentRun(project.id, options.runId, options.allowInactive)) {
      return NOTHING_HELD
    }

    const tree = await listDirectory(importRoot)
    const filters = normalizeSourceFileFilters(
      options.filters ??
        (await loadScheduledImportConfig(projectPath))?.filters ??
        options.sourceWatchConfig ??
        (isCurrentProject(project.id)
          ? settings().sourceWatchConfig
          : await loadSourceWatchConfig(project.id)),
    )
    const maxFileSizeBytes = filters.maxFileSizeMb * 1024 * 1024
    const db = await loadImportDb(projectPath, importRoot)
    const nextDb: ImportDb = { files: {}, lastScan: Date.now() }
    const nextStatCache: Record<string, ImportStat> = {}
    const changedFiles: Array<{ key: string; md5: string; destPath: string }> = []
    const observedEligibleKeys = new Set<string>()
    // Every file in the listing, eligible or not: a source whose file is listed but now excluded by
    // the user's rules was not lost by a bad scan.
    const listedKeys = new Set<string>()

    for (const file of collectFiles(tree)) {
      listedKeys.add(dbDirectoryKey(file.path))
      try {
        const sourcePath = normalizePath(file.path)
        if (
          shouldSkipScheduledImportFile(projectPath, sourcePath) ||
          shouldSkipScheduledImportConfigFile(sourcePath) ||
          !isPathAllowedBySourceWatch(sourcePath, filters) ||
          !isIngestableSourcePath(sourcePath)
        ) {
          continue
        }

        const key = dbDirectoryKey(sourcePath)

        if (!isCurrentRun(project.id, options.runId, options.allowInactive)) {
          return NOTHING_HELD
        }

        const size = await getFileSize(sourcePath)
        if (size > Math.min(MAX_SCHEDULED_IMPORT_BYTES, maxFileSizeBytes)) {
          const limitMb = Math.min(100, filters.maxFileSizeMb)
          console.warn(
            `[scheduled-import] skipping ${sourcePath}: ${(size / 1024 / 1024).toFixed(1)} MB exceeds ${limitMb} MB limit`,
          )
          continue
        }

        observedEligibleKeys.add(key)

        // Fast path: if size and mtime are unchanged since the last scan,
        // reuse the recorded hash instead of re-reading and re-hashing the
        // file. Files whose stat differs, including imports from older
        // builds that have no cache entry yet, are still verified by content
        // hash below.
        const cachedStat = db.statCache?.[key]
        const mtime = await getFileModifiedTime(sourcePath)
        if (cachedStat && db.files[key] && cachedStat.size === size && cachedStat.mtime === mtime) {
          nextDb.files[key] = db.files[key]
          nextStatCache[key] = cachedStat
          continue
        }

        const md5 = await getFileMd5(sourcePath)
        nextStatCache[key] = { size, mtime }

        if (db.files[key] === md5) {
          nextDb.files[key] = md5
          continue
        }

        const destPath = scheduledImportDestinationForFile(projectPath, importRoot, file)
        if (normalizePath(destPath) !== sourcePath) {
          await copyFile(sourcePath, destPath)
        }
        changedFiles.push({ key, md5, destPath })
      } catch (err) {
        const key = dbDirectoryKey(file.path)
        if (db.files[key]) {
          nextDb.files[key] = db.files[key]
        }
        console.warn(`[scheduled-import] skipped ${file.path}:`, err)
      }
    }

    if (!isCurrentRun(project.id, options.runId, options.allowInactive)) {
      return NOTHING_HELD
    }

    let removedSourcesChanged = false
    const removedKeys = Object.keys(db.files).filter(
      (key) => !observedEligibleKeys.has(key) && !(key in nextDb.files),
    )
    const missingKeys = removedKeys.filter((key) => !listedKeys.has(key))
    const removal = checkScheduledImportRemovals({
      known: Object.keys(db.files).length,
      removed: missingKeys.length,
      seen: listedKeys.size,
      confirmed: options.confirmRemovals,
    })
    const keysToRemove = removal.allowed ? removedKeys : removedKeys.filter((key) => listedKeys.has(key))
    const keysToKeep = removedKeys.filter((key) => !keysToRemove.includes(key))
    if (isCurrentProject(project.id)) {
      removedSourcesChanged = await cleanupRemovedScheduledImports(
        project,
        importRoot,
        db,
        keysToRemove,
        nextDb,
      )
      for (const key of keysToKeep) nextDb.files[key] = db.files[key]
      if (!removal.allowed) {
        notifyHeldScheduledImportRemovals(project, importRoot, missingKeys.length, removal.reason)
        heldRemovals = missingKeys.length
      }
    } else {
      // Deleting waits until the project is open. Keep the records so that scan still sees the removals.
      for (const key of removedKeys) nextDb.files[key] = db.files[key]
    }

    if (!isCurrentRun(project.id, options.runId, options.allowInactive)) {
      return NOTHING_HELD
    }

    if (changedFiles.length > 0) {
      const destPaths = changedFiles.map((file) => file.destPath)
      if (isCurrentRun(project.id, options.runId, options.allowInactive)) {
        const ids = isCurrentProject(project.id)
          ? await enqueueSourceIngest(
              project,
              destPaths,
              settings().llmConfig,
            )
          : await ingestQueue().enqueueInactiveProjectBatch(
              project.id,
              project.path,
              destPaths.map((sourcePath) => ({
                sourcePath,
                folderContext: folderContextForSourcePath(sourcePath),
              })),
            )
        if (ids.length > 0) {
          for (const file of changedFiles) {
            nextDb.files[file.key] = file.md5
          }
        } else {
          console.warn("[scheduled-import] LLM is not configured; changed files were not marked imported")
        }
      }
    }


    if (
      isCurrentProject(project.id) &&
      (removedSourcesChanged || changedFiles.some((file) => nextDb.files[file.key]))
    ) {
      await workspace().filesChanged(projectPath, { bumpDataVersion: true })
    }

    nextDb.statCache = nextStatCache

    await saveImportDb(projectPath, importRoot, nextDb)

    if (nextDb.lastScan !== null) await workspace().scheduledImportScanned(projectPath, nextDb.lastScan)

    const imported = changedFiles.filter((file) => nextDb.files[file.key])
    if (imported.length > 0) {
      runs().log(run, `Queued ${imported.length} new or changed file(s) for processing`, {
        refs: imported.slice(0, 50).map((file) => ({ kind: "source" as const, path: file.destPath })),
      })
    }
    if (removedSourcesChanged) runs().log(run, "Removed sources whose files left the folder or are now excluded")
    if (heldRemovals > 0) {
      const why = `${heldRemovals} file(s) are missing from the folder. Their sources were kept; click Scan Now in the settings to confirm the removal.`
      runs().log(run, why, { level: "warn" })
      runs().update(run, { needsAttention: why })
    }
    runs().update(run, { stats: { files: listedKeys.size, queued: imported.length, kept: heldRemovals } })
    finishRun({
      state: "done",
      step: imported.length === 0 && heldRemovals === 0 && !removedSourcesChanged
        ? `No new or changed files (${listedKeys.size} checked)`
        : `${listedKeys.size} file(s) checked, ${imported.length} queued${heldRemovals > 0 ? `, ${heldRemovals} kept` : ""}`,
    })
  } catch (err) {
    console.error("Scheduled import scan failed:", err)
    finishRun({ state: "failed", step: "Scan failed", error: err instanceof Error ? err.message : String(err) })
  } finally {
    scanning = false
    if (!runFinished) runs().finish(run, { state: "stopped", step: "Stopped: the open project changed" })
  }
  return { heldRemovals }
}

/** Scans the open project's watched folder now, then checks all recent projects every minute for folders that are due. */
export function startScheduledImport(
  project: WikiProject,
  config: ScheduledImportConfig,
): void {
  stopScheduledImport()

  const runId = ++activeRunId
  void runScheduledImportSweep(project, config, runId, true).catch((err) => {
    console.error("Scheduled import sweep failed:", err)
  })

  scanTimer = setInterval(() => {
    void runScheduledImportSweep(project, config, runId, false).catch((err) => {
      console.error("Scheduled import sweep failed:", err)
    })
  }, 60 * 1000)
}

/** Goes through the open project and the recent projects and scans each watched folder that is due. The open project can be forced to scan. */
async function runScheduledImportSweep(
  activeProject: WikiProject,
  activeConfig: ScheduledImportConfig,
  runId: number,
  forceActive: boolean,
): Promise<void> {
  const recents = await getRecentProjects()
  const projects = [activeProject, ...recents.filter((item) => item.id !== activeProject.id)]
  for (const project of projects) {
    if (runId !== activeRunId) return
    let config: ScheduledImportConfig | null
    try {
      config = project.id === activeProject.id
        ? forceActive
          ? activeConfig
          : (await loadScheduledImportConfig(project.path)) ?? activeConfig
        : await loadScheduledImportConfig(project.path)
    } catch (err) {
      console.warn(`[scheduled-import] failed to load config for ${project.path}:`, err)
      continue
    }
    if (!config) continue
    if (!isScheduledImportDue(config) && !(project.id === activeProject.id && forceActive)) {
      continue
    }
    if (!config.enabled || !config.path || config.interval <= 0) {
      continue
    }
    await scanAndImport(project, config.path, {
      runId,
      allowInactive: project.id !== activeProject.id,
      filters: config.filters,
    })
  }
}

/** Stops the timer and makes any running sweep stop at the next project. */
export function stopScheduledImport(): void {
  activeRunId += 1
  if (scanTimer) {
    clearInterval(scanTimer)
    scanTimer = null
  }
}
