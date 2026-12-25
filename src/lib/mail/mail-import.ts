/**
 * Mail import: reads the mail files (.eml) in a folder, cleans them, groups them into conversations
 * and writes one Markdown source per conversation and month into `raw/sources/mail/`. Only files
 * whose text changed are written; those are queued for import into the wiki.
 *
 * Any mail program can feed it: save or export mails as .eml files into the folder.
 */
import {
  createDirectory,
  fileExists,
  getFileModifiedTime,
  getFileSize,
  listDirectory,
  readFile,
  readFileAsBase64,
  writeFile,
} from "@/commands/fs"
import { enqueueSourceIngest } from "@/lib/source-lifecycle"
import { normalizePath } from "@/lib/path-utils"
import { runs, settings, workspace } from "@/ports"
import type { FileNode, WikiProject } from "@/types/wiki"
import { parseEml } from "./mail-parse"
import { groupThreads, renderThread, type MailMessage } from "./mail-thread"

export interface MailImportOptions {
  /** Also import mail sent to lists or by machines (newsletters, notifications). */
  includeMassMail?: boolean
  signal?: AbortSignal
}

export interface MailImportResult {
  mailFiles: number
  messages: number
  conversations: number
  written: string[]
  skippedMassMail: number
  failed: string[]
}

interface CachedMail {
  mtime: number
  size: number
  message: MailMessage
}

interface MailImportCache {
  version: 1
  files: Record<string, CachedMail>
}

const CACHE_VERSION = 1

function cachePath(projectPath: string): string {
  return `${projectPath}/.llm-wiki/mail-import.json`
}

function isCache(value: unknown): value is MailImportCache {
  return typeof value === "object" && value !== null && "version" in value && value.version === CACHE_VERSION &&
    "files" in value && typeof value.files === "object" && value.files !== null
}

async function loadCache(projectPath: string): Promise<MailImportCache> {
  try {
    if (!(await fileExists(cachePath(projectPath)))) return { version: CACHE_VERSION, files: {} }
    const parsed: unknown = JSON.parse(await readFile(cachePath(projectPath)))
    return isCache(parsed) ? parsed : { version: CACHE_VERSION, files: {} }
  } catch {
    return { version: CACHE_VERSION, files: {} }
  }
}

function mailFiles(nodes: FileNode[]): string[] {
  return nodes.flatMap((node) => {
    if (node.is_dir) return mailFiles(node.children ?? [])
    return node.name.toLowerCase().endsWith(".eml") ? [normalizePath(node.path)] : []
  })
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return (await fileExists(path)) ? await readFile(path) : null
  } catch {
    return null
  }
}

/** Imports the mail files of `folder` into `project`. Recorded as a "mail-import" run. */
export async function importMailFolder(
  project: WikiProject,
  folder: string,
  options: MailImportOptions = {},
): Promise<MailImportResult> {
  const projectPath = normalizePath(project.path)
  const run = runs().start({
    activity: "mail-import",
    projectPath,
    trigger: "manual",
    step: "Reading the mail folder",
  })
  const controller = new AbortController()
  options.signal?.addEventListener("abort", () => controller.abort(), { once: true })
  runs().onStop(run, () => controller.abort())
  options = { ...options, signal: controller.signal }
  try {
    const result = await importMail(project, projectPath, normalizePath(folder), options, run)
    runs().update(run, {
      stats: {
        mails: result.messages,
        conversations: result.conversations,
        written: result.written.length,
        skipped: result.skippedMassMail,
        failed: result.failed.length,
      },
    })
    runs().finish(run, {
      state: options.signal?.aborted ? "stopped" : "done",
      step: result.written.length === 0
        ? "No new or changed conversations"
        : `${result.written.length} conversation file(s) written and queued for import`,
    })
    return result
  } catch (err) {
    runs().finish(run, { state: "failed", step: "Mail import failed", error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

async function importMail(
  project: WikiProject,
  projectPath: string,
  folder: string,
  options: MailImportOptions,
  run: string,
): Promise<MailImportResult> {
  const files = mailFiles(await listDirectory(folder))
  const cache = await loadCache(projectPath)
  const nextCache: MailImportCache = { version: CACHE_VERSION, files: {} }
  const failed: string[] = []
  runs().update(run, { step: `Reading ${files.length} mail file(s)`, progress: { done: 0, total: files.length } })

  for (const [index, path] of files.entries()) {
    if (options.signal?.aborted) break
    try {
      const [mtime, size] = await Promise.all([getFileModifiedTime(path), getFileSize(path)])
      const cached = cache.files[path]
      if (cached && cached.mtime === mtime && cached.size === size) {
        nextCache.files[path] = cached
      } else {
        const { base64 } = await readFileAsBase64(path)
        const name = path.split("/").pop() ?? path
        nextCache.files[path] = { mtime, size, message: await parseEml(base64ToBytes(base64), name) }
      }
    } catch (err) {
      failed.push(path)
      runs().log(run, `Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`, { level: "warn" })
    }
    if ((index + 1) % 25 === 0) runs().update(run, { progress: { done: index + 1, total: files.length } })
  }

  const all = Object.values(nextCache.files).map((entry) => entry.message)
  const kept = options.includeMassMail ? all : all.filter((message) => message.massSignals.length === 0)
  const threads = groupThreads(kept)
  runs().update(run, { step: `Writing ${threads.length} conversation(s)`, progress: { done: files.length, total: files.length } })

  const written: string[] = []
  for (const thread of threads) {
    if (options.signal?.aborted) break
    for (const file of renderThread(thread)) {
      const target = `${projectPath}/${file.path}`
      if ((await readIfExists(target)) === file.content) continue
      await createDirectory(target.slice(0, target.lastIndexOf("/")))
      await writeFile(target, file.content)
      written.push(file.path)
    }
  }

  await createDirectory(`${projectPath}/.llm-wiki`)
  await writeFile(cachePath(projectPath), JSON.stringify(nextCache))

  if (written.length > 0) {
    runs().log(run, `Wrote ${written.length} conversation file(s)`, {
      refs: written.slice(0, 100).map((path) => ({ kind: "source" as const, path })),
    })
    await workspace().filesChanged(projectPath, { bumpDataVersion: true })
    if (settings().project?.id === project.id) {
      await enqueueSourceIngest(project, written, settings().llmConfig)
    }
  }

  return {
    mailFiles: files.length,
    messages: all.length,
    conversations: threads.length,
    written,
    skippedMassMail: all.length - kept.length,
    failed,
  }
}
