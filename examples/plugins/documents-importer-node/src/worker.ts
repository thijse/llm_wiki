import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  definePlugin,
  discoverFoldersMatching,
  readCommonConnectorConfig,
  requireConfiguredFolders,
  slugify,
  splitCsvList,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

const PLAIN_TEXT_EXTS = new Set([".md", ".txt", ".csv", ".json", ".html", ".htm"])

/** Plain text is read directly; Word, Excel, PowerPoint and PDF go through the app's document reader. */
async function readDocumentText(
  ctx: PluginRunContext,
  fullPath: string,
  dataClass: "public" | "internal" | "restricted",
): Promise<string> {
  const ext = path.extname(fullPath).toLowerCase()
  if (PLAIN_TEXT_EXTS.has(ext)) return fs.readFile(fullPath, "utf8").catch(() => "")
  const bytes = await fs.readFile(fullPath).catch(() => null)
  if (!bytes) return ""
  const res = await ctx.attachments.process({
    name: path.basename(fullPath),
    base64: bytes.toString("base64"),
    sizeBytes: bytes.length,
    dataClass,
  })
  return res.keep ? res.summary ?? "" : ""
}

const VERSION_SUFFIX_RE = /(?:[-_.\s]+(?:v\d+(?:\.\d+)*|draft\d*|rev\d*|final|copy(?:\s*\(\d+\))?))+$/i

export function documentFamilyStem(fileName: string): string {
  const stem = path.basename(fileName, path.extname(fileName))
  const cleaned = stem.replace(VERSION_SUFFIX_RE, "").trim()
  return cleaned || stem
}

function classifyAuthorship(
  content: string,
  selfName: string,
): "mine" | "created" | "contributed" | "generated" {
  const lower = content.slice(0, 1_500).toLowerCase()
  if (selfName && lower.includes(selfName.toLowerCase())) return "mine"
  if (/^author\s*:/im.test(content)) return "created"
  if (/generated\s+by|auto-generated/i.test(lower)) return "generated"
  return "contributed"
}

async function syncDocuments(ctx: PluginRunContext) {
  const folders = requireConfiguredFolders(ctx, "Documents & Versioned Files Connector", [
    "sourceFolders",
    "sourceFolder",
  ])
  const common = readCommonConnectorConfig(ctx, ["sourceFolders", "sourceFolder"])
  const exts = new Set(
    splitCsvList(ctx.config.extensions, ".md, .txt, .csv, .docx, .pptx, .xlsx, .pdf").map((e) =>
      e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`,
    ),
  )
  const selfName = typeof ctx.config.selfName === "string" ? ctx.config.selfName.trim() : ""

  const dirs = await discoverFoldersMatching(folders, () => true, { stopAtMatch: false })
  const familyMap = new Map<string, { fullPath: string; mtimeMs: number; size: number; family: string }>()

  for (const dir of dirs) {
    if (ctx.signal.aborted) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!exts.has(ext)) continue
      const fullPath = path.join(dir, entry.name)
      const st = await fs.stat(fullPath).catch(() => null)
      if (!st) continue
      const family = documentFamilyStem(entry.name)
      const key = `${dir.toLowerCase()}::${family.toLowerCase()}`
      const prev = familyMap.get(key)
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        familyMap.set(key, { fullPath, mtimeMs: st.mtimeMs, size: st.size, family })
      }
    }
  }

  const records: PluginSourceRecord[] = []
  for (const entry of familyMap.values()) {
    if (ctx.signal.aborted) return
    const raw = ctx.dryRun
      ? "(preview)"
      : await readDocumentText(ctx, entry.fullPath, common.dataClass)
    if (!raw.trim()) continue
    const authorship = classifyAuthorship(raw, selfName)
    const dateStr = new Date(entry.mtimeMs).toISOString().slice(0, 10)
    const slug = slugify(entry.family)
    const md = [
      "---",
      "type: document",
      "connector: documents",
      `title: "${entry.family.replace(/"/g, '\\"')}"`,
      `date: ${dateStr}`,
      `authorship: ${authorship}`,
      `data_class: ${common.dataClass}`,
      `tags: [document, ${authorship}]`,
      "---",
      "",
      `# ${entry.family}`,
      "",
      raw.trim(),
    ].join("\n")

    records.push({
      id: `doc:${slug}`,
      title: entry.family,
      date: dateStr,
      relativePath: `documents/doc-${slug}.md`,
      dataClass: common.dataClass,
      tags: ["document", authorship],
      content: `${md.trimEnd()}\n`,
    })
  }

  return submitConnectorBatch(ctx, {
    records,
    checkpoint: `docs:${records.length}`,
    listingMode: "full",
    completeListing: true,
    confirmLargeDelete: common.confirmLargeDelete,
    itemLabel: "document family",
    totalSourceItems: familyMap.size,
    extraStats: { families: familyMap.size },
    nextState: { familiesScanned: familyMap.size, syncedAt: new Date().toISOString() },
  })
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncDocuments,
      preview: syncDocuments,
    },
  }),
)
