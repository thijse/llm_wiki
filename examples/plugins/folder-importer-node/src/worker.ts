import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  definePlugin,
  startPluginWorker,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

async function walkFiles(rootDir: string, allowedExts: Set<string>): Promise<string[]> {
  const out: string[] = []
  const visit = async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(full)
      } else {
        const ext = path.extname(entry.name).toLowerCase()
        if (allowedExts.size === 0 || allowedExts.has(ext)) {
          out.push(full)
        }
      }
    }
  }
  await visit(rootDir)
  return out.sort()
}

async function importFolder(ctx: PluginRunContext) {
  const sourceFolder = typeof ctx.config.sourceFolder === "string" ? ctx.config.sourceFolder.trim() : ""
  if (!sourceFolder) {
    throw new Error("Choose an external source folder in Settings -> Plugins first.")
  }
  const stat = await fs.stat(sourceFolder).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new Error(`Source folder "${sourceFolder}" does not exist or is not a folder`)
  }

  const extRaw = typeof ctx.config.extensions === "string" ? ctx.config.extensions : ".md, .txt"
  const exts = new Set(
    extRaw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.startsWith(".") ? s : `.${s}`)),
  )
  const dataClass =
    ctx.config.dataClass === "public" || ctx.config.dataClass === "restricted"
      ? ctx.config.dataClass
      : "internal"
  const confirmLargeDelete = ctx.config.confirmLargeDelete === true

  const files = await walkFiles(sourceFolder, exts)
  const records: PluginSourceRecord[] = []

  for (let i = 0; i < files.length; i += 1) {
    if (ctx.signal.aborted) return
    const full = files[i]
    const rel = path.relative(sourceFolder, full).replace(/\\/g, "/")
    ctx.progress({
      message: `Reading ${i + 1} of ${files.length}: ${rel}`,
      completed: i + 1,
      total: files.length,
    })
    const content = await fs.readFile(full, "utf8")
    const stem = path.basename(rel, path.extname(rel))
    const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(stem)
    const relMd = rel.replace(/\.[^.]+$/, ".md")
    records.push({
      id: `folder:${rel.toLowerCase()}`,
      title: stem.replace(/[-_]+/g, " ").trim() || stem,
      date: dateMatch ? dateMatch[1] : undefined,
      relativePath: `folder-import/${relMd}`,
      content,
      dataClass,
    })
  }

  if (ctx.dryRun) {
    return {
      summary: `Preview: found ${records.length} matching file(s) in folder`,
      stats: { found: records.length },
    }
  }

  const submitRes = await ctx.sources.submit({
    records,
    checkpoint: `count:${records.length}`,
    listingMode: "full",
    completeListing: true,
    confirmLargeDelete,
  })

  const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
  const accepted = receipts.filter((r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project")).length
  const unchanged = receipts.filter((r) => isRecord(r) && r.status === "unchanged").length
  const held = isRecord(submitRes) && Array.isArray(submitRes.heldDeletions) ? submitRes.heldDeletions.length : 0

  return {
    summary: `Imported ${accepted} new/changed, ${unchanged} unchanged${held > 0 ? `, ${held} deletion(s) held` : ""}`,
    stats: { accepted, unchanged, held },
    needsAttention:
      held > 0
        ? `Held back ${held} deletion(s) because more than 10% of files disappeared. Turn on "Confirm bulk deletions" in plugin settings to remove them.`
        : undefined,
  }
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: importFolder,
      preview: importFolder,
    },
  }),
)
