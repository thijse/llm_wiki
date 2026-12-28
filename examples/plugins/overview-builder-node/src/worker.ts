import {
  definePlugin,
  parseFrontmatter,
  startPluginWorker,
  upsertOwnedSection,
  type PluginCommandOutput,
  type PluginIndexEntry,
  type PluginRunContext,
} from "@/plugin-sdk"
import {
  buildNarratorInput,
  buildOverviewTable,
  cleanNarration,
  highestDataClass,
  isOverviewCandidate,
  isOverviewCurrent,
  matchesOverview,
  overviewRuleKey,
  parseOverviewDefinitions,
  shouldWaitAfterFailure,
  type DataClass,
  type OverviewDefinition,
  type OverviewPage,
  type StoredOverviewState,
} from "@/lib/overviews"

const PLUGIN_ID = "overview-builder"

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function targetPath(id: string): string {
  return `wiki/overviews/${id}.md`
}

function storedStates(raw: unknown): Record<string, StoredOverviewState> {
  if (!isRecord(raw)) return {}
  const out: Record<string, StoredOverviewState> = {}
  for (const [id, v] of Object.entries(raw)) {
    if (isRecord(v) && typeof v.ruleKey === "string" && isRecord(v.inputs)) {
      const inputs: Record<string, string> = {}
      for (const [p, ver] of Object.entries(v.inputs)) if (typeof ver === "string") inputs[p] = ver
      out[id] = {
        ruleKey: v.ruleKey,
        inputs,
        status: v.status === "current" || v.status === "failed" ? v.status : "needs-refresh",
        ...(typeof v.refreshedAt === "string" ? { refreshedAt: v.refreshedAt } : {}),
        ...(typeof v.error === "string" ? { error: v.error } : {}),
      }
    }
  }
  return out
}

function newPageHeader(def: OverviewDefinition, dataClass: DataClass): string {
  return [
    "---",
    "type: overview",
    `title: ${JSON.stringify(def.title)}`,
    "tags: [overview]",
    `overview_id: ${def.id}`,
    `data_class: ${dataClass}`,
    "---",
    "",
    `# ${def.title}`,
    ...(def.description ? ["", def.description] : []),
  ].join("\n")
}

/** Keeps the page's frontmatter, except that `data_class` follows the strictest input. */
function withDataClass(content: string, dataClass: DataClass): string {
  if (!content.startsWith("---")) return content
  const end = content.indexOf("\n---", 3)
  if (end === -1) return content
  const fm = content.slice(0, end)
  const nextFm = /^data_class:.*$/m.test(fm)
    ? fm.replace(/^data_class:.*$/m, `data_class: ${dataClass}`)
    : `${fm}\ndata_class: ${dataClass}`
  return `${nextFm}${content.slice(end)}`
}

async function readCandidates(ctx: PluginRunContext): Promise<OverviewPage[]> {
  const paths = (await ctx.wiki.list()).filter(isOverviewCandidate)
  const pages: OverviewPage[] = []
  for (let i = 0; i < paths.length; i += 1) {
    if (ctx.signal.aborted) break
    ctx.progress({ message: `Reading ${i + 1} of ${paths.length} pages`, completed: i + 1, total: paths.length })
    const page = await ctx.wiki.read(paths[i])
    const { frontmatter, body } = parseFrontmatter(page.content)
    pages.push({ path: page.path, version: page.version, frontmatter, body })
  }
  return pages
}

/** True when a page the overview used changed, or a new matching page appeared, during the refresh. */
async function inputsMovedDuringRefresh(
  ctx: PluginRunContext,
  def: OverviewDefinition,
  knownPaths: Set<string>,
  inputs: Record<string, string>,
): Promise<boolean> {
  for (const [p, version] of Object.entries(inputs)) {
    const now = await ctx.wiki.read(p).catch(() => null)
    if (!now || now.version !== version) return true
  }
  for (const p of (await ctx.wiki.list()).filter(isOverviewCandidate)) {
    if (knownPaths.has(p)) continue
    const page = await ctx.wiki.read(p).catch(() => null)
    if (page && matchesOverview(def, { path: p, frontmatter: parseFrontmatter(page.content).frontmatter })) return true
  }
  return false
}

async function narrate(
  ctx: PluginRunContext,
  def: OverviewDefinition,
  table: string,
  pages: OverviewPage[],
): Promise<string> {
  const role = ctx.config.modelRole === "heavy" ? "heavy" : "light"
  const maxPages = typeof ctx.config.narratorMaxPages === "number" ? ctx.config.narratorMaxPages : 20
  const charsPerPage = typeof ctx.config.narratorCharsPerPage === "number" ? ctx.config.narratorCharsPerPage : 600
  const gen = await ctx.models.generate({
    role,
    systemPrompt: ctx.prompts.narrator,
    userPrompt: buildNarratorInput(def, table, pages, { maxPages, charsPerPage }),
    dataClass: highestDataClass(pages),
    maxTokens: 800,
  })
  return cleanNarration(gen.text)
}

async function buildOverviews(ctx: PluginRunContext): Promise<PluginCommandOutput | void> {
  const file = await ctx.files.read("overviews")
  const { definitions, problems } = parseOverviewDefinitions(file.data)
  for (const problem of problems) ctx.log(problem, { level: "warn" })
  const prevState = await ctx.state.read()
  const states = storedStates(prevState.overviews)

  if (definitions.length === 0) {
    if (!ctx.dryRun) {
      await ctx.index.register([])
      await ctx.state.write({ overviews: {} })
    }
    return {
      summary: "No overviews are defined yet. Add one in the plugin's settings (Overview definitions).",
      stats: { overviews: 0 },
    }
  }

  const candidates = await readCandidates(ctx)
  if (ctx.signal.aborted) return
  const knownPaths = new Set(candidates.map((p) => p.path))
  const publication = ctx.config.publication === "propose" ? "propose" : "apply"
  let refreshed = 0
  let upToDate = 0
  let failed = 0
  const nextStates: Record<string, StoredOverviewState> = {}
  const entries: PluginIndexEntry[] = []

  for (const def of definitions) {
    if (ctx.signal.aborted) return
    const rel = targetPath(def.id)
    const matched = candidates.filter((p) => matchesOverview(def, p))
    const inputs = Object.fromEntries(matched.map((p) => [p.path, p.version]))
    const ruleKey = overviewRuleKey(def)
    const existing = await ctx.wiki.read(rel).catch(() => null)
    if (existing && parseFrontmatter(existing.content).frontmatter?.overview_id !== def.id) {
      ctx.log(
        `${rel} already exists and was not made for the overview "${def.id}". It was left alone; choose another id, or add "overview_id: ${def.id}" to its frontmatter to let this plugin maintain it.`,
        { level: "warn", refs: [{ kind: "page", path: rel }] },
      )
      nextStates[def.id] = { ruleKey, inputs, status: "failed", error: "The page belongs to someone else" }
      failed += 1
      continue
    }
    const entry: PluginIndexEntry = {
      path: rel,
      title: def.title,
      description: def.description || `${matched.length} page(s)`,
      priority: def.priority,
    }

    // In propose mode a page that does not exist yet waits in Review; don't propose it again.
    if (isOverviewCurrent(states[def.id], ruleKey, inputs, existing !== null || publication === "propose")) {
      nextStates[def.id] = states[def.id]
      entries.push(entry)
      upToDate += 1
      continue
    }

    if (ctx.trigger !== "manual" && shouldWaitAfterFailure(states[def.id], ruleKey, inputs, Date.now())) {
      nextStates[def.id] = states[def.id]
      if (existing) entries.push(entry)
      failed += 1
      continue
    }

    if (ctx.dryRun) {
      ctx.log(`Would refresh "${def.title}" (${matched.length} page(s))`, { refs: [{ kind: "page", path: rel }] })
      refreshed += 1
      continue
    }

    const table = buildOverviewTable(def, matched)
    let summaryError = ""
    let content = existing?.content ?? null
    if (def.summary && matched.length > 0) {
      try {
        const text = await narrate(ctx, def, table, matched)
        content = upsertOwnedSection(content, PLUGIN_ID, "summary", `## Summary\n\n${text}`, newPageHeader(def, highestDataClass(matched)))
      } catch (err) {
        if (ctx.signal.aborted) return
        const message = err instanceof Error ? err.message : String(err)
        if (/not allowed by project data policy/i.test(message)) {
          // Retrying cannot help until the user changes the data policy; the table is still written.
          ctx.log(`No summary for "${def.title}": its pages may not be sent to the configured model (${message}).`, { level: "warn" })
        } else {
          summaryError = message
          ctx.log(`The summary for "${def.title}" could not be written: ${summaryError}`, { level: "warn" })
        }
      }
    }
    const tableBody = [
      `## Pages (${matched.length})`,
      "",
      table,
      "",
      `_Selected by: ${describeSelection(def)}._`,
    ].join("\n")
    content = upsertOwnedSection(content, PLUGIN_ID, "table", tableBody, newPageHeader(def, highestDataClass(matched)))
    content = withDataClass(content, highestDataClass(matched))

    try {
      const [receipt] = await ctx.changes.submit([
        {
          path: rel,
          mode: publication,
          content,
          baseVersion: existing?.version,
          reason: `Refreshed the overview "${def.title}" from ${matched.length} page(s)`,
          evidence: matched.slice(0, 20).map((p) => p.path),
        },
      ])
      const outcome = receipt?.outcome ?? "written"
      if (outcome === "discussion") throw new Error(receipt?.note ?? "The change was held for review")
      const moved = await inputsMovedDuringRefresh(ctx, def, knownPaths, inputs)
      const status: StoredOverviewState["status"] = summaryError ? "failed" : moved ? "needs-refresh" : "current"
      nextStates[def.id] = {
        ruleKey,
        inputs,
        status,
        refreshedAt: new Date().toISOString(),
        ...(summaryError ? { error: summaryError } : {}),
      }
      if (outcome !== "proposed" || existing) entries.push(entry)
      if (summaryError) failed += 1
      else if (outcome === "unchanged") upToDate += 1
      else refreshed += 1
      if (outcome !== "unchanged") ctx.log(
        `${outcome === "proposed" ? "Proposed" : "Refreshed"} "${def.title}" (${matched.length} page(s))${moved ? "; its pages changed meanwhile, so it will refresh again" : ""}`,
        { refs: [{ kind: "page", path: rel }] },
      )
    } catch (err) {
      if (ctx.signal.aborted) return
      const message = err instanceof Error ? err.message : String(err)
      nextStates[def.id] = { ruleKey, inputs, status: "failed", refreshedAt: new Date().toISOString(), error: message }
      if (existing) entries.push(entry)
      failed += 1
      ctx.log(`Could not refresh "${def.title}": ${message}`, { level: "warn", refs: [{ kind: "page", path: rel }] })
    }
  }

  for (const id of Object.keys(states)) {
    if (!definitions.some((d) => d.id === id)) {
      ctx.log(`Overview "${id}" is no longer defined. Its page ${targetPath(id)} was kept; delete it yourself if you no longer need it.`)
    }
  }

  if (!ctx.dryRun) {
    // Writes only when the index text differs, so this also repairs a hand-edited index.
    await ctx.index.register(entries)
    await ctx.state.write({ overviews: nextStates })
  }

  const total = definitions.length
  return {
    summary: ctx.dryRun
      ? `Preview: ${refreshed} of ${total} overview(s) would be refreshed`
      : failed > 0
        ? `Refreshed ${refreshed} of ${total} overview(s); ${failed} failed`
        : refreshed === 0
          ? `All ${total} overview(s) are up to date`
          : `Refreshed ${refreshed} of ${total} overview(s)`,
    stats: { overviews: total, refreshed, upToDate, failed },
  }
}

function describeSelection(def: OverviewDefinition): string {
  const parts = [
    def.select.types.length ? `type ${def.select.types.join(" or ")}` : "",
    def.select.tags.length ? `tag ${def.select.tags.join(" or ")}` : "",
    def.select.folders.length ? `folder ${def.select.folders.join(" or ")}` : "",
  ].filter(Boolean)
  return parts.join(", and ")
}

startPluginWorker(
  definePlugin({
    commands: {
      run: buildOverviews,
      preview: buildOverviews,
    },
  }),
)
