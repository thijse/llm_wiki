import {
  PluginConfigurationError,
  definePlugin,
  parseSourceSubmitCounts,
  readCommonConnectorConfig,
  startPluginWorker,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"
import {
  formatDirectoryLine,
  parseTeamsPeopleArray,
  personSlug,
  readTeamsPeopleFromFolder,
  syncDirectoryProfilesToWiki,
  type TeamsPersonProfile,
} from "../../shared/teams-base"
import { readTeamsPeopleViaMcp } from "../../shared/teams-mcp-client"

async function syncTeamsPeople(ctx: PluginRunContext) {
  const common = readCommonConnectorConfig(ctx, ["exportFolder", "sourceFolder"])
  const exportFolder = common.sourceFolder
  const sourceMode = typeof ctx.config.sourceMode === "string" ? ctx.config.sourceMode : "auto"
  const fixturePeople = Array.isArray(ctx.input.fixturePeople) ? ctx.input.fixturePeople : null
  const mcpServerScript = typeof ctx.input.mcpServerScript === "string" ? ctx.input.mcpServerScript : undefined

  let profiles: TeamsPersonProfile[] = []
  if (fixturePeople) {
    profiles = parseTeamsPeopleArray(fixturePeople)
  } else if (sourceMode === "export-folder") {
    if (!exportFolder) {
      throw new PluginConfigurationError(
        "Choose a Teams export folder in Settings, Activity, Teams People Directory first.",
      )
    }
    profiles = await readTeamsPeopleFromFolder(exportFolder)
  } else if (sourceMode === "msteams-mcp") {
    profiles = await readTeamsPeopleViaMcp({
      mcpServerScript,
      pluginDisplayName: "Teams People Directory",
      signal: ctx.signal,
    })
  } else if (exportFolder) {
    profiles = await readTeamsPeopleFromFolder(exportFolder)
  } else {
    profiles = await readTeamsPeopleViaMcp({
      mcpServerScript,
      pluginDisplayName: "Teams People Directory",
      signal: ctx.signal,
    })
  }

  const withPhotos = profiles.filter((p) => Boolean(p.photoBytesBase64)).length
  if (ctx.dryRun) {
    return {
      summary: `Preview: found ${profiles.length} directory profile(s) (${withPhotos} with photo)`,
      stats: { profiles: profiles.length, photosFound: withPhotos },
    }
  }

  const lines = [
    "---",
    "type: directory",
    "connector: teams",
    'title: "Teams People Directory"',
    `data_class: ${common.dataClass}`,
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
        dataClass: common.dataClass,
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
    accepted = parseSourceSubmitCounts(submitRes).accepted
  }

  const { pagesChanged, photosWritten } = await syncDirectoryProfilesToWiki(
    ctx,
    "teams-people",
    profiles,
    {
      updatePersonPages: ctx.config.updatePersonPages !== false,
      createMissingPages: ctx.config.createMissingPages === true,
    },
  )

  await ctx.state.write({
    lastCount: profiles.length,
    photosWritten,
    syncedAt: new Date().toISOString(),
  })

  const photoSuffix = photosWritten > 0 ? `, ${photosWritten} photo(s) saved` : ""
  return {
    summary: `Synced ${profiles.length} profile(s) (${accepted} directory source(s), ${pagesChanged} person page(s) updated${photoSuffix})`,
    stats: {
      profiles: profiles.length,
      sourcesAccepted: accepted,
      pagesChanged,
      photosWritten,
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
