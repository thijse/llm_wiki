/**
 * Window-side calls for files, folders, projects and page history in the Rust core.
 * Most functions here are thin wrappers that pass their arguments to one Tauri command.
 *
 * Writes, copies and deletes send the current write author along, so the write gate in the Rust core
 * can record who made each change. Some writes refuse relative paths before they reach Rust.
 */
import { invoke } from "./host"
import { currentWriteAuthor } from "./write-context"
import type { FileNode } from "@/types/wiki"
import { isAbsolutePath } from "@/lib/path-utils"

/** Raw shape returned by the Rust commands; `lib/project-open.ts` adds the id. */
export interface RawProject {
  name: string
  path: string
}

/** Reads a file as text (Rust command `read_file`); PDF and Office files come back as extracted text. */
export async function readFile(
  path: string,
  options?: { extractImages?: boolean },
): Promise<string> {
  return invoke<string>("read_file", {
    path,
    extractImages: options?.extractImages,
  })
}

/** A write the gate held back: an automated author would undo a recent change, or the page loops. */
export interface HeldWrite {
  kind: "re-revert" | "loop"
  reason: string
}

/** Reads the gate's "Held (<kind>): <reason>" error (see `gate_write` in fs.rs). */
export function parseHeldWrite(err: unknown): HeldWrite | null {
  const message = err instanceof Error ? err.message : String(err)
  const match = /Held \((re-revert|loop)\): (.+)$/s.exec(message)
  return match ? { kind: match[1] as HeldWrite["kind"], reason: match[2] } : null
}

/** Writes text to a file at an absolute path through the write gate, which may hold the write back. */
export async function writeFile(path: string, contents: string): Promise<void> {
  assertAbsoluteFsPath("writeFile", path)
  return invoke<void>("write_file", { path, contents, who: currentWriteAuthor() })
}



/** Writes binary data, given as base64 text, to a file at an absolute path (Rust command `write_file_base64`). */
export async function writeFileBase64(path: string, base64: string): Promise<void> {
  assertAbsoluteFsPath("writeFileBase64", path)
  return invoke<void>("write_file_base64", { path, base64, who: currentWriteAuthor() })
}

/** Writes text to a file at an absolute path through the write gate (Rust command `write_file_atomic`). */
export async function writeFileAtomic(path: string, contents: string): Promise<void> {
  assertAbsoluteFsPath("writeFileAtomic", path)
  return invoke<void>("write_file_atomic", { path, contents, who: currentWriteAuthor() })
}

/**
 * List a directory tree. Dot-prefixed entries (`.claude`, `.env`,
 * `.llm-wiki`, …) are hidden by default; pass `includeHidden: true`
 * only for the `raw/sources` content area, where dotfolders are
 * legitimate user-added sources. See `entry_is_visible` in fs.rs.
 */
export interface ListDirectoryOptions {
  includeHidden?: boolean
  maxDepth?: number
}

// In-flight dedupe only: entries are removed when the request settles. Each
// caller receives its own tree copy when a request is actually shared, so
// accidental in-place mutations do not leak across concurrent waiters.
interface PendingListDirectory {
  request: Promise<FileNode[]>
  shared: boolean
}

const pendingListDirectory = new Map<string, PendingListDirectory>()

/** Makes a deep copy of a file tree, so callers that share one request do not change each other's tree. */
function cloneFileNodes(nodes: FileNode[]): FileNode[] {
  return nodes.map((node) => ({
    ...node,
    children: node.children ? cloneFileNodes(node.children) : node.children,
  }))
}

/** Lists a folder tree (Rust command `list_directory`); identical calls made at the same time share one request. */
export async function listDirectory(
  path: string,
  includeHiddenOrOptions: boolean | ListDirectoryOptions = false,
): Promise<FileNode[]> {
  const options =
    typeof includeHiddenOrOptions === "boolean"
      ? { includeHidden: includeHiddenOrOptions }
      : includeHiddenOrOptions
  const includeHidden = options.includeHidden ?? false
  const maxDepth = options.maxDepth
  const requestKey = JSON.stringify([path, includeHidden, maxDepth ?? null])
  const pending = pendingListDirectory.get(requestKey)
  if (pending) {
    pending.shared = true
    return pending.request.then(cloneFileNodes)
  }

  const request = invoke<FileNode[]>("list_directory", {
    path,
    includeHidden,
    maxDepth,
  }).finally(() => {
    pendingListDirectory.delete(requestKey)
  })
  const entry: PendingListDirectory = { request, shared: false }
  pendingListDirectory.set(requestKey, entry)
  return request.then((nodes) => (entry.shared ? cloneFileNodes(nodes) : nodes))
}

/** Copies one file to a new place, recording the current write author (Rust command `copy_file`). */
export async function copyFile(
  source: string,
  destination: string
): Promise<void> {
  return invoke("copy_file", { source, destination, who: currentWriteAuthor() })
}

/** Copies a folder with everything in it and returns the paths of the copied files at the destination. */
export async function copyDirectory(
  source: string,
  destination: string
): Promise<string[]> {
  return invoke<string[]>("copy_directory", { source, destination })
}

/** Extracts the text of a source file and keeps it in a cache for later reads (Rust command `preprocess_file`). */
export async function preprocessFile(path: string): Promise<string> {
  return invoke<string>("preprocess_file", { path })
}

/** Deletes a file; for a file inside a project the write gate records the delete (Rust command `delete_file`). */
export async function deleteFile(path: string): Promise<void> {
  return invoke("delete_file", { path, who: currentWriteAuthor() })
}

/** Returns the wiki pages that mention a source file name in their front matter or text. */
export async function findRelatedWikiPages(
  projectPath: string,
  sourceName: string
): Promise<string[]> {
  return invoke<string[]>("find_related_wiki_pages", { projectPath, sourceName })
}

/** Creates a folder at an absolute path (Rust command `create_directory`). */
export async function createDirectory(path: string): Promise<void> {
  assertAbsoluteFsPath("createDirectory", path)
  return invoke<void>("create_directory", { path })
}

/** Tells whether a file or folder exists at the path (Rust command `file_exists`). */
export async function fileExists(path: string): Promise<boolean> {
  return invoke<boolean>("file_exists", { path })
}

/** Tells whether the path is a folder (Rust command `is_directory`). */
export async function isDirectory(path: string): Promise<boolean> {
  return invoke<boolean>("is_directory", { path })
}

/** Returns when the file was last changed, in milliseconds since 1 January 1970. */
export async function getFileModifiedTime(path: string): Promise<number> {
  return invoke<number>("get_file_modified_time", { path })
}

/** Returns the file size in bytes (Rust command `get_file_size`). */
export async function getFileSize(path: string): Promise<number> {
  return invoke<number>("get_file_size", { path })
}

/** Returns the MD5 checksum of the file as hexadecimal text, used to tell whether its content changed. */
export async function getFileMd5(path: string): Promise<string> {
  return invoke<string>("get_file_md5", { path })
}

export interface FileHistoryEntry {
  id: string
  path: string
  timestamp: number
  author: string
  tool: string
  content: string
}

export interface FileHistoryStats {
  bytes: number
  files: number
  entries: number
}

export interface FileHistorySettings {
  enabled: boolean
  maxVersionsPerFile: number
}

/** Reads the project's page history settings (Rust command `get_file_history_settings`). */
export async function getFileHistorySettings(projectPath: string): Promise<FileHistorySettings> {
  return invoke<FileHistorySettings>("get_file_history_settings", { projectPath })
}

/** Saves the project's page history settings and returns the settings as stored. */
export async function setFileHistorySettings(
  projectPath: string,
  settings: FileHistorySettings,
): Promise<FileHistorySettings> {
  return invoke<FileHistorySettings>("set_file_history_settings", { projectPath, settings })
}

/** Returns how much space the project's page history uses, with its file and entry counts. */
export async function getFileHistoryStats(projectPath: string): Promise<FileHistoryStats> {
  return invoke<FileHistoryStats>("get_file_history_stats", { projectPath })
}

/** Deletes all saved page history of the project (Rust command `clear_file_history`). */
export async function clearFileHistory(projectPath: string): Promise<void> {
  return invoke<void>("clear_file_history", { projectPath })
}

/** Returns the saved earlier versions of one page (Rust command `list_file_history`). */
export async function listFileHistory(projectPath: string, filePath: string): Promise<FileHistoryEntry[]> {
  return invoke<FileHistoryEntry[]>("list_file_history", { projectPath, filePath })
}

/** Puts an earlier version of a page back, first saving the current text as a history entry. */
export async function restoreFileHistory(projectPath: string, filePath: string, entryId: string): Promise<string> {
  return invoke<string>("restore_file_history", { projectPath, filePath, entryId })
}

/** Replaces a selected piece of a page with an AI proposal, but only if the text around it has not changed since. */
export async function applyTextSelectionEdit(input: {
  projectPath: string
  filePath: string
  prefix: string
  selectedText: string
  suffix: string
  replacement: string
}): Promise<string> {
  return invoke<string>("apply_text_selection_edit", input)
}

export interface PageLinkEntry {
  title: string
  path?: string
  snippet?: string
}

export interface PageLinksResponse {
  outgoing: PageLinkEntry[]
  backlinks: PageLinkEntry[]
  missing: PageLinkEntry[]
}

/** Returns a page's outgoing links, the pages that link to it, and its links to pages that do not exist yet. */
export async function getPageLinks(projectPath: string, filePath: string): Promise<PageLinksResponse> {
  return invoke<PageLinksResponse>("get_page_links", { projectPath, filePath })
}

/** Creates a page for a link that points nowhere yet; Rust picks a safe file name that never overwrites a page. */
export async function createMissingWikiPage(
  projectPath: string,
  title: string,
  content?: string,
): Promise<string> {
  return invoke<string>("create_missing_wiki_page", { projectPath, title, content })
}

/** Throws when a path is relative, so a write cannot land in an unexpected folder. */
function assertAbsoluteFsPath(operation: string, path: string): void {
  if (!isAbsolutePath(path)) {
    throw new Error(`${operation} requires an absolute path: ${path}`)
  }
}

/** Mirror of `commands::fs::FileBase64` (Rust side). */
export interface FileBase64 {
  base64: string
  mimeType: string
}

/**
 * Read any file off disk as base64 + a guessed mime type. The
 * vision-caption pipeline uses this to pick up extracted images
 * without having to read them as UTF-8 strings (PNG bytes aren't
 * valid UTF-8 — `readFile` would corrupt them).
 */
export async function readFileAsBase64(path: string): Promise<FileBase64> {
  return invoke<FileBase64>("read_file_as_base64", { path })
}

/** Creates a new wiki project folder with the given name (Rust command `create_project`). */
export async function createProject(name: string, path: string): Promise<RawProject> {
  return invoke<RawProject>("create_project", { name, path })
}

/** Checks that a folder is a wiki project and returns its name and path (Rust command `open_project`). */
export async function openProject(path: string): Promise<RawProject> {
  return invoke<RawProject>("open_project", { path })
}

/** Opens the project folder in the system file manager (Rust command `open_project_folder`). */
export async function openProjectFolder(path: string): Promise<void> {
  return invoke<void>("open_project_folder", { path })
}

/** Opens a file or folder inside the project with the system's default program; paths outside the project are refused. */
export async function openPathInProject(projectPath: string, targetPath: string): Promise<void> {
  return invoke<void>("open_path_in_project", { projectPath, targetPath })
}

/** Returns the state of the local server that receives browser clips, as text ("error: ..." on failure). */
export async function clipServerStatus(): Promise<string> {
  return invoke<string>("clip_server_status")
}

/** Returns the state of the local HTTP API server, as text ("error: ..." on failure). */
export async function apiServerStatus(): Promise<string> {
  return invoke<string>("api_server_status")
}

/** Makes the local HTTP API server drop its cached settings so it reads them again; returns "ok" on success. */
export async function apiServerReloadConfig(): Promise<string> {
  return invoke<string>("api_server_reload_config")
}

/** Returns the path of the MCP server's start script, so the user can register it in other tools. */
export async function mcpServerEntryPath(): Promise<string> {
  return invoke<string>("mcp_server_entry_path")
}
