import {
  definePlugin,
  parseFrontmatter,
  startPluginWorker,
  upsertOwnedSection,
  type PluginRunContext,
} from "@/plugin-sdk"

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

async function runSemanticLinker(ctx: PluginRunContext) {
  const maxPages = typeof ctx.config.maxPages === "number" ? ctx.config.maxPages : 15
  const publication = ctx.config.publication === "apply" ? "apply" : "propose"
  const role = ctx.config.modelRole === "medium" || ctx.config.modelRole === "heavy" || ctx.config.modelRole === "vision"
    ? ctx.config.modelRole
    : "light"

  const prevState = await ctx.state.read()
  const seenVersions: Record<string, string> = isRecord(prevState.seenVersions)
    ? Object.fromEntries(
        Object.entries(prevState.seenVersions).filter(([, v]) => typeof v === "string") as Array<[string, string]>,
      )
    : {}

  const allPaths = (await ctx.wiki.list()).filter((p) => {
    const lower = p.toLowerCase()
    return (
      !lower.startsWith("wiki/sources/") &&
      !lower.startsWith("wiki/lists/") &&
      !["wiki/index.md", "wiki/overview.md", "wiki/log.md"].includes(lower)
    )
  })

  const changedPages: Array<{ path: string; title: string; content: string; version: string }> = []
  for (const rel of allPaths) {
    if (ctx.signal.aborted) return
    const page = await ctx.wiki.read(rel)
    if (seenVersions[rel] === page.version) continue
    const { frontmatter } = parseFrontmatter(page.content)
    const title = typeof frontmatter?.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : rel.replace(/^wiki\//i, "").replace(/\.md$/i, "")
    changedPages.push({ path: rel, title, content: page.content, version: page.version })
    if (changedPages.length >= maxPages) break
  }

  if (ctx.dryRun) {
    return {
      summary: `Preview: ${changedPages.length} changed page(s) ready for semantic linking`,
      stats: { candidates: changedPages.length },
    }
  }

  let linksAddedOrProposed = 0
  for (let i = 0; i < changedPages.length; i += 1) {
    if (ctx.signal.aborted) return
    const page = changedPages[i]
    ctx.progress({
      message: `Analyzing ${i + 1} of ${changedPages.length}: ${page.title}`,
      completed: i + 1,
      total: changedPages.length,
    })

    const searchRes = await ctx.wiki.search(page.title, { topK: 6, method: "bm25" })
    const rawResults = isRecord(searchRes) && Array.isArray(searchRes.results) ? searchRes.results : []
    const candidates = rawResults
      .filter((r): r is Record<string, unknown> => isRecord(r) && typeof r.path === "string" && r.path !== page.path)
      .slice(0, 4)

    if (candidates.length === 0) {
      seenVersions[page.path] = page.version
      continue
    }

    const userPrompt = [
      `Source page: ${page.path} (${page.title})`,
      page.content.slice(0, 1200),
      "",
      "Search candidates:",
      ...candidates.map((c) => `- ${String(c.path)} (${String(c.title ?? "")}): ${String(c.snippet ?? "")}`),
    ].join("\n")

    const gen = await ctx.models.generate({
      role,
      systemPrompt: ctx.prompts.linker,
      userPrompt,
      maxTokens: 400,
    })

    const match = /\{[\s\S]*\}/.exec(gen.text)
    if (match) {
      try {
        const parsed: unknown = JSON.parse(match[0])
        const accepted = isRecord(parsed) && Array.isArray(parsed.accepted) ? parsed.accepted : []
        const validLinks = accepted.flatMap((item) => {
          if (
            isRecord(item) &&
            typeof item.target === "string" &&
            typeof item.why === "string" &&
            item.target.startsWith("wiki/") &&
            item.target !== page.path
          ) {
            return [{
              target: item.target,
              relation: typeof item.relation === "string" ? item.relation : "relates to",
              why: item.why,
            }]
          }
          return []
        })

        if (validLinks.length > 0) {
          const bullets = validLinks.map((l) => {
            const relNoExt = l.target.replace(/^wiki\//i, "").replace(/\.md$/i, "")
            return `- [[${relNoExt}]] (${l.relation}) — ${l.why}`
          })
          const nextContent = upsertOwnedSection(
            page.content,
            "semantic-linker",
            "related",
            `## Related connections\n\n${bullets.join("\n")}`,
          )
          await ctx.changes.submit([
            {
              path: page.path,
              mode: publication,
              content: nextContent,
              baseVersion: page.version,
              reason: `Connected ${validLinks.length} semantically related page(s)`,
            },
          ])
          linksAddedOrProposed += validLinks.length
        }
      } catch {
        // Ignore malformed JSON from a single page and continue.
      }
    }
    seenVersions[page.path] = page.version
  }

  await ctx.state.write({ seenVersions })
  return {
    summary:
      linksAddedOrProposed === 0
        ? `Checked ${changedPages.length} page(s); no new semantic links needed`
        : `${publication === "apply" ? "Added" : "Proposed"} ${linksAddedOrProposed} semantic link(s) across ${changedPages.length} page(s)`,
    stats: { checked: changedPages.length, links: linksAddedOrProposed },
  }
}

startPluginWorker(
  definePlugin({
    commands: {
      run: runSemanticLinker,
      preview: runSemanticLinker,
    },
  }),
)
