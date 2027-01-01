/**
 * Connector template with the optional triage step. Copy this plugin to start a new connector.
 *
 * It imports note files (.md and .txt) from a folder, and shows the four parts every connector can use:
 *   1. Fetch: read the items and turn each into a source record with a stable id.
 *   2. Rules (no model): leave out known noise, clean the text, and collect facts for the model. The rules are
 *      in a file the user can edit (`managedFiles`).
 *   3. AI filter (optional): the host's `sources.triage` with this plugin's own prompt and a short text per item.
 *   4. AI rewrite (optional): a model call per kept item, with this plugin's own prompt, whose answer is added
 *      above the original text.
 * Steps 3 and 4 are off until the user turns them on, so the connector works without any AI model.
 */
import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  PluginConfigurationError,
  contentVersionHex,
  definePlugin,
  readCommonConnectorConfig,
  requireConfiguredFolder,
  startPluginWorker,
  submitConnectorBatch,
  type PluginRunContext,
  type PluginSourceRecord,
  type PluginTriageCandidate,
} from "@/plugin-sdk"

/** One rule from the rules file. */
interface TemplateRule {
  field: "title" | "text"
  pattern: RegExp
  action: "skip" | "keep" | "remove"
  note?: string
}

/** Reads the rules from the managed file; entries with a bad pattern or unknown action are left out. */
async function readRules(ctx: PluginRunContext): Promise<TemplateRule[]> {
  const file = await ctx.files.read<{ rules?: unknown[] }>("rules")
  const rules: TemplateRule[] = []
  for (const raw of file.data.rules ?? []) {
    if (typeof raw !== "object" || raw === null) continue
    const r = raw as Record<string, unknown>
    if ((r.field !== "title" && r.field !== "text") || typeof r.pattern !== "string") continue
    if (r.action !== "skip" && r.action !== "keep" && r.action !== "remove") continue
    try {
      // "m" lets ^ and $ match at line ends in the text.
      rules.push({ field: r.field, pattern: new RegExp(r.pattern, "im"), action: r.action, note: typeof r.note === "string" ? r.note : undefined })
    } catch {
      ctx.log(`Rule "${r.pattern}" is not a valid regular expression and was ignored`, { level: "warn" })
    }
  }
  return rules
}

/** What the rules decided for one item. */
interface RuledItem {
  record: PluginSourceRecord
  /** Facts for the AI filter, such as the notes of matching keep rules. */
  facts: string[]
}

/**
 * Step 2: applies the rules to each record. Skip rules leave the record out, remove rules cut matching text,
 * and keep rules add their note as a fact for the model.
 */
function applyRules(records: readonly PluginSourceRecord[], rules: readonly TemplateRule[]): RuledItem[] {
  const out: RuledItem[] = []
  for (const record of records) {
    const valueOf = (field: TemplateRule["field"]) => (field === "title" ? record.title : record.content)
    if (rules.some((r) => r.action === "skip" && r.pattern.test(valueOf(r.field)))) continue
    let content = record.content
    for (const r of rules.filter((x) => x.action === "remove" && x.field === "text")) {
      content = content.replace(new RegExp(r.pattern.source, "gim"), "").trimEnd()
    }
    const facts = rules
      .filter((r) => r.action === "keep" && r.pattern.test(valueOf(r.field)))
      .map((r) => `The user's rules say to keep this: ${r.note ?? r.pattern.source}`)
    out.push({ record: { ...record, content: `${content}\n` }, facts })
  }
  return out
}

/** The short text the AI filter judges: the title and the first 1,500 characters of the note. */
function triageTextOf(record: PluginSourceRecord): string {
  const body = record.content.replace(/\s+/g, " ").trim()
  return `Title: ${record.title}\n\n${body.length > 1_500 ? `${body.slice(0, 1_497)}...` : body}`
}

/** Step 1: reads the note files of the folder (not its subfolders) into source records with stable ids. */
async function fetchNotes(ctx: PluginRunContext, folder: string, dataClass: PluginSourceRecord["dataClass"]): Promise<PluginSourceRecord[]> {
  const entries = await fs.readdir(folder, { withFileTypes: true })
  const records: PluginSourceRecord[] = []
  for (const entry of entries) {
    if (ctx.signal.aborted) break
    if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue
    // One kind of line ending, so the rules' patterns work the same on every system.
    const content = (await fs.readFile(path.join(folder, entry.name), "utf8")).replace(/\r\n?/g, "\n")
    const stem = entry.name.replace(/\.[^.]+$/, "")
    records.push({
      id: `note:${entry.name.toLowerCase()}`,
      title: stem.replace(/[-_]+/g, " ").trim() || stem,
      date: /\b(\d{4}-\d{2}-\d{2})\b/.exec(stem)?.[1],
      relativePath: `notes/${stem}.md`,
      content,
      dataClass,
    })
  }
  return records
}

/** Runs the four steps and submits the kept notes. */
async function importNotes(ctx: PluginRunContext) {
  const folder = requireConfiguredFolder(ctx, "Connector Template with Triage")
  const stat = await fs.stat(folder).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new PluginConfigurationError(`Source folder "${folder}" does not exist or is not a folder.`)
  }
  const common = readCommonConnectorConfig(ctx)

  // 1. Fetch.
  const fetched = await fetchNotes(ctx, folder, common.dataClass)

  // 2. Rules: free, so they always run first.
  const ruled = applyRules(fetched, await readRules(ctx))
  ctx.log(`Rules kept ${ruled.length} of ${fetched.length} note(s)`)
  if (ctx.dryRun) {
    return { summary: `Would import up to ${ruled.length} note(s)`, stats: { found: fetched.length, afterRules: ruled.length } }
  }

  // 3. AI filter through the host. With AI off the host still hides secrets and reuses the user's earlier
  // choices, and keeps everything else.
  const candidates: PluginTriageCandidate[] = ruled.map(({ record, facts }) => ({
    id: record.id,
    title: record.title,
    content: record.content,
    triageText: triageTextOf(record),
    date: record.date,
    relativePath: record.relativePath,
    dataClass: record.dataClass,
    facts: facts.length > 0 ? facts : undefined,
    digestLine: record.content.replace(/\s+/g, " ").trim().slice(0, 160),
  }))
  const { decisions } = await ctx.sources.triage({ candidates, useAi: common.useAiTriage, promptId: "triage" })
  const byId = new Map(decisions.map((d) => [d.id, d]))
  const kept: PluginSourceRecord[] = []
  for (const { record } of ruled) {
    const d = byId.get(record.id)
    // "low" items are already a line in the host's weekly digest; "inbox" items wait for the user.
    if (d && d.action !== "high") continue
    const body = d?.redactedContent ?? record.content
    kept.push({ ...record, content: d?.inShortBlock ? `${d.inShortBlock}\n\n${body}` : body })
  }

  // 4. AI rewrite: one call per kept item that changed. The answer is saved in the plugin state with a
  // fingerprint of the note and the prompt, so an unchanged note is not rewritten (and not ingested again)
  // on every run. A failed call keeps the item as it is.
  const state = await ctx.state.read()
  const rewrites: Record<string, { version: string; text: string }> =
    typeof state.rewrites === "object" && state.rewrites !== null ? (state.rewrites as Record<string, { version: string; text: string }>) : {}
  if (ctx.config.rewriteWithAi === true && ctx.prompts.rewrite) {
    for (let i = 0; i < kept.length; i += 1) {
      if (ctx.signal.aborted) break
      ctx.progress({ message: `Rewriting ${i + 1} of ${kept.length}`, completed: i + 1, total: kept.length })
      const version = await contentVersionHex(`${ctx.prompts.rewrite}\n${kept[i].content}`)
      let text = rewrites[kept[i].id]?.version === version ? rewrites[kept[i].id].text : ""
      if (!text) {
        try {
          const res = await ctx.models.generate({
            role: "medium",
            systemPrompt: ctx.prompts.rewrite,
            userPrompt: kept[i].content.slice(0, 12_000),
            dataClass: kept[i].dataClass,
          })
          text = res.text.trim()
          if (text) rewrites[kept[i].id] = { version, text }
        } catch (err) {
          ctx.log(`Rewrite of "${kept[i].title}" failed; kept as it is: ${err instanceof Error ? err.message : String(err)}`, { level: "warn" })
        }
      }
      if (text) kept[i] = { ...kept[i], content: `${text}\n\n---\n\n${kept[i].content}` }
    }
  }

  return submitConnectorBatch(ctx, {
    records: kept,
    checkpoint: `notes:${kept.length}`,
    listingMode: "cursor",
    itemLabel: "note",
    totalSourceItems: fetched.length,
    extraStats: { found: fetched.length, afterRules: ruled.length },
    nextState: { ...state, rewrites },
  })
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: importNotes,
      preview: importNotes,
    },
  }),
)
