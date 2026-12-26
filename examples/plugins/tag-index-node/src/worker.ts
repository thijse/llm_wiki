import {
  definePlugin,
  parseFrontmatter,
  startPluginWorker,
  upsertOwnedSection,
  type PluginRunContext,
} from "@/plugin-sdk"

const TARGET_PAGE = "wiki/lists/tags-index.md"

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException("Cancelled", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

async function buildTagIndex(ctx: PluginRunContext) {
  const minPages = typeof ctx.config.minPagesPerTag === "number" ? ctx.config.minPagesPerTag : 1
  const outputTitle = typeof ctx.config.outputTitle === "string" && ctx.config.outputTitle.trim()
    ? ctx.config.outputTitle.trim()
    : "Pages by Tag"
  const ignoredRaw = typeof ctx.config.ignoredTags === "string" ? ctx.config.ignoredTags : ""
  const ignored = new Set(
    ignoredRaw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
  const delayMs = typeof ctx.input.simulateDelayMs === "number" ? ctx.input.simulateDelayMs : 0

  const allPaths = (await ctx.wiki.list()).filter(
    (p) => p.toLowerCase() !== TARGET_PAGE && !p.toLowerCase().startsWith("wiki/lists/"),
  )

  const byTag = new Map<string, Array<{ relNoExt: string; title: string }>>()
  for (let i = 0; i < allPaths.length; i += 1) {
    if (ctx.signal.aborted) return
    if (delayMs > 0) await sleep(delayMs, ctx.signal)
    const rel = allPaths[i]
    ctx.progress({
      message: `Scanning ${i + 1} of ${allPaths.length} pages`,
      completed: i + 1,
      total: allPaths.length,
    })
    const page = await ctx.wiki.read(rel)
    const { frontmatter } = parseFrontmatter(page.content)
    const relNoExt = rel.replace(/^wiki\//i, "").replace(/\.md$/i, "")
    const fallbackTitle = relNoExt.split("/").pop() ?? relNoExt
    const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : fallbackTitle
    const rawTags = Array.isArray(frontmatter?.tags)
      ? frontmatter.tags
      : typeof frontmatter?.tags === "string"
        ? [frontmatter.tags]
        : []
    for (const rawTag of rawTags) {
      const tag = String(rawTag).trim().toLowerCase()
      if (!tag || ignored.has(tag)) continue
      const list = byTag.get(tag) ?? []
      list.push({ relNoExt, title })
      byTag.set(tag, list)
    }
  }

  const keptTags = Array.from(byTag.entries())
    .filter(([, pages]) => pages.length >= minPages)
    .sort(([a], [b]) => a.localeCompare(b))

  const intro = (ctx.prompts.intro ?? "").trim()
  const lines: string[] = []
  if (intro) lines.push(intro, "")
  lines.push(`Total tags listed: **${keptTags.length}**`, "")
  for (const [tag, pages] of keptTags) {
    const sortedPages = [...pages].sort((a, b) => a.title.localeCompare(b.title))
    lines.push(`## #${tag} (${sortedPages.length})`, "")
    for (const p of sortedPages) {
      lines.push(`- [[${p.relNoExt}|${p.title}]]`)
    }
    lines.push("")
  }

  let existingContent: string | null = null
  let baseVersion: string | undefined
  try {
    const existing = await ctx.wiki.read(TARGET_PAGE)
    existingContent = existing.content
    baseVersion = existing.version
  } catch {
    existingContent = null
  }

  const header = [
    "---",
    "type: index",
    `title: "${outputTitle.replace(/"/g, '\\"')}"`,
    "tags: [list, tags]",
    "---",
    "",
    `# ${outputTitle}`,
  ].join("\n")

  const nextContent = upsertOwnedSection(
    existingContent,
    "tag-index",
    "tags",
    lines.join("\n"),
    header,
  )

  const hasCredential = Object.keys(ctx.credentials).length > 0 ? 1 : 0
  if (nextContent === existingContent) {
    await ctx.state.write({ lastTagCount: keptTags.length, scannedPages: allPaths.length })
    return {
      summary: `Tag index is already up to date (${keptTags.length} tag(s))`,
      stats: { tags: keptTags.length, scanned: allPaths.length, credentialsLoaded: hasCredential },
    }
  }

  await ctx.changes.submit([
    {
      path: TARGET_PAGE,
      action: "write",
      content: nextContent,
      baseVersion,
      reason: `Updated tag index (${keptTags.length} tag(s) across ${allPaths.length} pages)`,
    },
  ])
  await ctx.state.write({ lastTagCount: keptTags.length, scannedPages: allPaths.length })

  return {
    summary: `${ctx.dryRun ? "Would update" : "Updated"} tag index (${keptTags.length} tag(s))`,
    stats: { tags: keptTags.length, scanned: allPaths.length, credentialsLoaded: hasCredential },
  }
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: buildTagIndex,
      preview: buildTagIndex,
    },
  }),
)
