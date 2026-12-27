import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  PluginConfigurationError,
  definePlugin,
  readCommonConnectorConfig,
  requireConfiguredFolder,
  splitCsvList,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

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
  const sourceFolder = requireConfiguredFolder(ctx, "Folder Source Importer")
  const stat = await fs.stat(sourceFolder).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new PluginConfigurationError(`Source folder "${sourceFolder}" does not exist or is not a folder.`)
  }

  const common = readCommonConnectorConfig(ctx)
  const exts = new Set(
    splitCsvList(ctx.config.extensions, ".md, .txt")
      .map((s) => s.toLowerCase())
      .map((s) => (s.startsWith(".") ? s : `.${s}`)),
  )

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
      dataClass: common.dataClass,
    })
  }

  return submitConnectorBatch(ctx, {
    records,
    checkpoint: `count:${records.length}`,
    listingMode: "full",
    completeListing: true,
    confirmLargeDelete: common.confirmLargeDelete,
    itemLabel: "file",
    extraStats: { found: records.length },
  })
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
