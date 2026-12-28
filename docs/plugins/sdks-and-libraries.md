# SDKs and Base Libraries

You can use the built-in SDKs in TypeScript and C# so you do not have to write JSON-RPC message framing, line splitting, owned-section markers, or cursor handling by hand. Both SDKs follow the same behavior verified by shared test cases in `src/plugin-sdk/shared-sdk-cases.json`.

## TypeScript and Node.js SDK (`src/plugin-sdk/index.ts`)

Node plugins import from `@/plugin-sdk` and are bundled into a single standalone `worker.mjs` file by Vite so they carry zero runtime `node_modules` dependencies.

### Entry point

Wrap your plugin with `definePlugin` and pass it to `startPluginWorker`:

```ts
import { definePlugin, PluginConfigurationError, startPluginWorker } from "@/plugin-sdk"

startPluginWorker(
  definePlugin({
    async healthCheck(projectPath) {
      return { healthy: true }
    },
    async commands: {
      async run(ctx) {
        ctx.progress({ message: "Scanning...", completed: 0, total: 10 })
        // ...
        return { summary: "Done", stats: { items: 10 } }
      },
    },
  }),
)
```

If setup is incomplete (for example, a required folder is empty), throw `new PluginConfigurationError("...")`. The SDK catches it and calls `run.finish` with `needsAttention` instead of failing the run.

### Key helpers in `@/plugin-sdk`

- `ctx.wiki`: `list()`, `read(path)`, `search(query, options)`, `graph(path)`, `readiness(paths)`, and `writeMedia(path, base64)`.
- `ctx.models`: `generate({ role, systemPrompt, userPrompt, dataClass, maxTokens })`.
- `ctx.changes`: `submit(changes, defaultMode)`.
- `ctx.index`: `register(entries)` to list the plugin's pages in `index.md` and `overview.md` (capability `"index.register"`).
- `ctx.trigger`: why the run started (`"manual"`, `"preview"` or an event label), for example to retry failed work at once when the user starts a run by hand.
- `ctx.sources`: `submit(batch)` and `status(pathOrId)`.
- `ctx.files`: `read<T>(id)` and `write(id, data)` for comment-preserving JSON files declared in `managedFiles`.
- `ctx.state`: `read()` and `write(nextState)`.
- `ctx.progress(...)`, `ctx.log(...)`, `ctx.heartbeat()`, and `ctx.signal` (an `AbortSignal` triggered on `run.cancel`).
- Folder-list and connector helpers:
  - `readConfiguredFolders(ctx, folderKeys)` and `requireConfiguredFolders(ctx, pluginDisplayName, folderKeys)`: Read `"folder-list"` arrays (`{ path, includeSubdirs }`) as well as legacy single-string folder fields.
  - `discoverFoldersMatching(folders, predicate, options)`: Walks configured folders (1 level deep when `includeSubdirs` is `false`, or recursively when `includeSubdirs` is `true`) and returns matching directory paths.
- Text and commented-JSON helpers:
  - `upsertOwnedSection(existingContent, pluginId, sectionName, sectionBody, newPageHeader)`: Inserts or replaces an owned block at the bottom of a page.
  - `upsertHeaderOwnedSection(existingContent, pluginId, sectionName, sectionBody, newPageHeader)`: Inserts or replaces an owned block right beneath the first `#` heading (used for person directory cards and photos).
  - `parseCommentedJson(text)`, `stringifyCommentedJson(value, options)`, `extractJsonComments(text)`, and `stripJsonComments(text)`: Read and write JSON files with `//` and `/* ... */` comments and trailing commas preserved.
  - `parseFrontmatter(content)`, `extractOwnedSections(content)`, `restoreOwnedSections(...)`, `stripOwnedSectionMarkers(...)`, `slugify(value)`, and `contentVersionHex(content)`.

### Shared TypeScript connector helpers (`examples/plugins/shared/`)

If you are building a connector that talks to Microsoft Teams or shares common connector patterns, `examples/plugins/shared/` provides reusable helpers:

- `examples/plugins/shared/teams-base.ts`: Display name normalization, JSON export parsers (`parseTeamsPeopleArray`, `parseTeamsChatsArray`), and date helpers.
- `examples/plugins/shared/teams-mcp-client.ts`: `ReadOnlyMcpStdioClient`, a stdio client for `msteams-mcp` with a strict read-only tool allowlist (`teams_status`, `teams_list_*`, `teams_get_*`, `teams_find_*`, `teams_search_*`, `teams_read_*`) and clean process shutdown.

To build all Node and C# example plugins and stage them into `dist-plugins/`:

```powershell
node scripts/build-example-plugins.mjs
```

## C# and .NET SDK (`plugins-dotnet/LlmWiki.PluginSdk`)

C# plugins target .NET 10 and reference `plugins-dotnet/LlmWiki.PluginSdk/LlmWiki.PluginSdk.csproj`.

### Entry point

Implement `ILlmWikiPlugin` and run it with `PluginWorkerHost`:

```csharp
using LlmWiki.PluginSdk;

return await new PluginWorkerHost(new MyPlugin()).RunAsync();
```

`PluginWorkerHost` runs a background reader loop on standard input so `run.cancel` and host RPC responses are processed concurrently while your `ExecuteAsync` method awaits I/O or COM calls. Throw `PluginConfigurationException` when setup is missing to report `needsAttention` cleanly.

### Key methods on `PluginRunContext` (C#)

- Configuration helpers: `GetConfigString(key, fallback)`, `GetConfigInt(key, fallback)`, `GetConfigBool(key, fallback)`, `GetCommonConnectorConfig(folderKeys)`, and `SplitCsvList(raw)`.
- Progress, files, and state: `ReportProgress(message, completed, total)`, `Log(text, level)`, `Heartbeat()`, `ReadManagedFileAsync(id, ct)`, `WriteManagedFileAsync(id, data, ct)`, `ReadStateAsync(ct)`, `WriteStateAsync(state, ct)`, and `ReadCursorUtcAsync(cursorProperty, lookbackDays, ct)`.
- Wiki and sources: `ListWikiPagesAsync(ct)`, `ReadWikiPageAsync(path, ct)`, `WriteMediaAsync(relativeMediaPath, bytes, ct)`, `SubmitChangesAsync(changes, defaultMode, ct)`, `RegisterIndexEntriesAsync(entries, ct)`, `SubmitSourcesAsync(batch, ct)`, and `SubmitConnectorBatchAsync(...)`. `Trigger` says why the run started.
- AI models: `GenerateModelTextAsync(userPrompt, systemPrompt, role, dataClass, maxTokens, ct)`.
- Text and commented-JSON helpers: `WikiTextHelpers` (`Slugify`, `ContentVersionHex`, `UpsertOwnedSection`, `UpsertHeaderOwnedSection`, `SplitFrontmatter`, `StripOwnedMarkers`, `FormatDataClass`) and `CommentedJson` (`StripComments`, `ParseDocument`, `Deserialize<T>`, `ExtractComments`, `Stringify`).

### Mail and Outlook base library (`plugins-dotnet/LlmWiki.Mail`)

If you are building a C# mail or calendar connector, `plugins-dotnet/LlmWiki.Mail` provides shared message normalization, thread grouping, digest formatting, and Outlook COM helpers used by `plugins-dotnet/LlmWiki.OutlookConnector`.

To build and test the C# plugins:

```powershell
pwsh -File scripts/build-dotnet-plugins.ps1
dotnet run --project plugins-dotnet/LlmWiki.PluginTests/LlmWiki.PluginTests.csproj -c Release
```

## Python and other languages

Any language can run as a plugin without an SDK as long as it reads one JSON-RPC 2.0 line at a time from standard input and writes one JSON-RPC 2.0 line at a time to standard output (flushing after every line, using `python -u -s` in `plugin.json`). See `examples/plugins/reading-stats-python/worker.py` for a complete, minimal example.
