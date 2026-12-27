import {
  definePlugin,
  startPluginWorker,
  upsertOwnedSection,
  type PluginChange,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"
import {
  formatDirectoryLine,
  isRecord,
  parseTeamsPeopleArray,
  personSlug,
  readTeamsPeopleFromFolder,
} from "../../shared/teams-base"

async function syncTeamsPeople(ctx: PluginRunContext) {
  const exportFolder = typeof ctx.config.exportFolder === "string" ? ctx.config.exportFolder.trim() : ""
  const fixturePeople = Array.isArray(ctx.input.fixturePeople) ? ctx.input.fixturePeople : null
  if (!exportFolder && !fixturePeople) {
    throw new Error("Choose a Teams export folder in Settings -> Activity -> Teams People Directory first.")
  }

  const profiles = fixturePeople
    ? parseTeamsPeopleArray(fixturePeople)
    : await readTeamsPeopleFromFolder(exportFolder)

  if (ctx.dryRun) {
    return {
      summary: `Preview: found ${profiles.length} directory profile(s)`,
      stats: { profiles: profiles.length },
    }
  }

  const dataClass =
    ctx.config.dataClass === "public" || ctx.config.dataClass === "restricted"
      ? ctx.config.dataClass
      : "internal"

  const lines = [
    "---",
    "type: directory",
    "connector: teams",
    'title: "Teams People Directory"',
    `data_class: ${dataClass}`,
    "tags: [teams, directory, people]",
    "---",
    "",
    "# Teams People Directory",
    "",
    ...profiles.map((p) => `- [[people/${personSlug(p.displayName)}|${p.displayName}]] — ${formatDirectoryLine(p).replace(/^\*\*Directory:\*\*\s*/, "")}`),
    "",
  ]

  const records: PluginSourceRecord[] = profiles.length > 0
    ? [{
        id: "teams-people:directory",
        title: "Teams People Directory",
        relativePath: "teams/teams-people-directory.md",
        dataClass,
        tags: ["teams", "directory"],
        people: profiles.map((p) => p.displayName),
        content: lines.join("\n"),
      }]
    : []

  let accepted = 0
  if (records.length > 0) {
    const submitRes = await ctx.sources.submit({
      records,
      checkpoint: `people:${profiles.length}`,
      listingMode: "full",
      completeListing: true,
    })
    const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
    accepted = receipts.filter((r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project")).length
  }

  let pagesChanged = 0
  if (ctx.config.updatePersonPages !== false && profiles.length > 0) {
    const allWiki = await ctx.wiki.list()
    const existingSet = new Set(allWiki.map((p) => p.toLowerCase()))
    const changes: PluginChange[] = []

    for (const profile of profiles) {
      if (ctx.signal.aborted) return
      const slug = personSlug(profile.displayName)
      const targetPath = `wiki/people/${slug}.md`
      if (!existingSet.has(targetPath.toLowerCase())) continue
      const page = await ctx.wiki.read(targetPath)
      const updated = upsertOwnedSection(
        page.content,
        "teams-people",
        "profile",
        formatDirectoryLine(profile),
      )
      if (updated !== page.content) {
        changes.push({
          path: targetPath,
          action: "write",
          mode: "apply",
          content: updated,
          baseVersion: page.version,
          reason: `Updated directory profile for ${profile.displayName}`,
        })
      }
    }

    if (changes.length > 0) {
      const changeReceipts = await ctx.changes.submit(changes)
      pagesChanged = changeReceipts.filter((r) => r.outcome === "written").length
    }
  }

  await ctx.state.write({
    lastCount: profiles.length,
    syncedAt: new Date().toISOString(),
  })

  return {
    summary: `Synced ${profiles.length} profile(s) (${accepted} directory source(s), ${pagesChanged} person page(s) updated)`,
    stats: {
      profiles: profiles.length,
      sourcesAccepted: accepted,
      pagesChanged,
    },
  }
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncTeamsPeople,
      preview: syncTeamsPeople,
    },
  }),
)
