/**
 * Per-project raw staging cache (`.llm-wiki/staging/<pluginId>/`).
 *
 * Connectors store cleaned, fetched raw items here outside `raw/sources/`.
 * Re-render (`--no-fetch` / `reRenderOnly`) reads directly from this cache so
 * formatting, redaction, or triage changes regenerate `raw/sources/` in seconds
 * without touching Outlook COM or Microsoft Teams again.
 */
import { createHash } from "node:crypto"
import { createDirectory, fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"
import type { FileNode } from "@/types/wiki"

export interface StagingItemRecord {
  id: string
  pluginId: string
  updatedAt: string
  messageCount?: number
  attachmentCount?: number
  latestIso?: string
  data: unknown
}

/** Replaces characters that are not safe in a folder name with underscores. */
function safePluginDir(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")
}

/** Builds a safe file name for an item: a readable part of its id plus a short hash, so different ids never share a file. */
function itemFileName(id: string): string {
  const stem = id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 12)
  return `${stem || "item"}-${hash}.json`
}

/** Returns the staging folder of a plugin inside the project's .llm-wiki folder. */
export function stagingDirForPlugin(projectPath: string, pluginId: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/staging/${safePluginDir(pluginId)}`
}

/** Reads one staged item. Returns null if it is missing or cannot be read. */
export async function readStagingItem(
  projectPath: string,
  pluginId: string,
  id: string,
): Promise<StagingItemRecord | null> {
  const dir = stagingDirForPlugin(projectPath, pluginId)
  const full = `${dir}/${itemFileName(id)}`
  if (!(await fileExists(full).catch(() => false))) return null
  try {
    const raw: unknown = JSON.parse(await readFile(full))
    if (!isRecord(raw) || typeof raw.id !== "string") return null
    return {
      id: raw.id,
      pluginId: typeof raw.pluginId === "string" ? raw.pluginId : pluginId,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      messageCount: typeof raw.messageCount === "number" ? raw.messageCount : undefined,
      attachmentCount: typeof raw.attachmentCount === "number" ? raw.attachmentCount : undefined,
      latestIso: typeof raw.latestIso === "string" ? raw.latestIso : undefined,
      data: raw.data,
    }
  } catch {
    return null
  }
}

/** Saves one item in the plugin's staging folder with the current time, and returns what was saved. */
export async function writeStagingItem(
  projectPath: string,
  pluginId: string,
  record: Omit<StagingItemRecord, "pluginId" | "updatedAt">,
): Promise<StagingItemRecord> {
  const dir = stagingDirForPlugin(projectPath, pluginId)
  await createDirectory(dir)
  const full = `${dir}/${itemFileName(record.id)}`
  const payload: StagingItemRecord = {
    id: record.id,
    pluginId,
    updatedAt: new Date().toISOString(),
    ...(record.messageCount !== undefined ? { messageCount: record.messageCount } : {}),
    ...(record.attachmentCount !== undefined ? { attachmentCount: record.attachmentCount } : {}),
    ...(record.latestIso !== undefined ? { latestIso: record.latestIso } : {}),
    data: record.data,
  }
  await writeFileAtomic(full, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** Returns the paths of all JSON files in a file tree, including those in subfolders. */
function collectJsonFiles(nodes: readonly FileNode[]): string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) out.push(...collectJsonFiles(node.children))
    } else if (node.path.toLowerCase().endsWith(".json")) {
      out.push(normalizePath(node.path))
    }
  }
  return out
}

/** Reads all staged items of a plugin, skipping files that cannot be read. */
export async function listStagingItems(
  projectPath: string,
  pluginId: string,
): Promise<StagingItemRecord[]> {
  const dir = stagingDirForPlugin(projectPath, pluginId)
  const nodes = await listDirectory(dir, { includeHidden: true, maxDepth: 2 }).catch(() => [])
  const files = collectJsonFiles(nodes)
  const items: StagingItemRecord[] = []
  for (const file of files) {
    try {
      const raw: unknown = JSON.parse(await readFile(file))
      if (!isRecord(raw) || typeof raw.id !== "string") continue
      items.push({
        id: raw.id,
        pluginId: typeof raw.pluginId === "string" ? raw.pluginId : pluginId,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
        messageCount: typeof raw.messageCount === "number" ? raw.messageCount : undefined,
        attachmentCount: typeof raw.attachmentCount === "number" ? raw.attachmentCount : undefined,
        latestIso: typeof raw.latestIso === "string" ? raw.latestIso : undefined,
        data: raw.data,
      })
    } catch {
      // Skip corrupt staging entries.
    }
  }
  return items.sort((a, b) => (a.latestIso ?? "").localeCompare(b.latestIso ?? "") || a.id.localeCompare(b.id))
}
