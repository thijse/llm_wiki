# SDKs and Base Libraries

You can use the built-in SDKs in TypeScript, C#, and Python so you do not have to write JSON-RPC message framing, line splitting, owned-section markers, or cursor handling by hand. All three SDKs use the same names and behave the same way, which the shared test cases in `src/plugin-sdk/shared-sdk-cases.json` and `src/plugin-sdk/sdk-parity.test.ts` check.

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
- `ctx.models`: `generate({ role, systemPrompt, userPrompt, dataClass, maxTokens })` and `describeImage({ imageBase64, mimeType, prompt, dataClass, maxTokens })`.
- `ctx.changes`: `submit(changes, defaultMode)`.
- `ctx.index`: `register(entries)` to list the plugin's pages in `index.md` and `overview.md` (capability `"index.register"`).
- `ctx.trigger`: why the run started (`"manual"`, `"preview"` or an event label), for example to retry failed work at once when the user starts a run by hand.
- `ctx.sources`: `submit(batch)`, `status(pathOrId)`, and `triage({ candidates, useAi, promptId, mode, role, onModelFailure })`.
- `ctx.staging`: `read(id)`, `write({ id, messageCount, attachmentCount, latestIso, data })`, and `list()`.
- `ctx.attachments`: `process({ name, mimeType, base64, textContent, sizeBytes, dataClass })`.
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

### Naming: the same names in every language

The C# and Python SDKs use the same names as the TypeScript SDK. Only the letter case changes (and C# adds `Async` to methods that wait), following each language's normal style:

| | TypeScript | C# | Python |
|---|---|---|---|
| Host call `wiki.read` | `ctx.wiki.read(path)` | `await context.Wiki.ReadAsync(path, ct)` | `ctx.wiki.read(path)` |
| Host call `wiki.writeMedia` | `ctx.wiki.writeMedia(...)` | `context.Wiki.WriteMediaAsync(...)` | `ctx.wiki.write_media(...)` |
| Run details | `ctx.dryRun`, `ctx.config` | `context.DryRun`, `context.Config` | `ctx.dry_run`, `ctx.config` |
| Types | `PluginSourceRecord` | `PluginSourceRecord` | `PluginSourceRecord` |
| Fields | `relativePath` | `RelativePath` | `relative_path` |
| Helpers | `readCommonConnectorConfig(ctx)` | `ConnectorHelpers.ReadCommonConnectorConfig(context)` | `read_common_connector_config(ctx)` |
| Setup error | `PluginConfigurationError` | `PluginConfigurationException` | `PluginConfigurationError` |
| Cancellation | `ctx.signal` (AbortSignal) | `CancellationToken` argument | `ctx.signal` (threading.Event) |
| Package | `@/plugin-sdk` | `LlmWiki.PluginSdk` | `llm_wiki_plugin_sdk` |

The types shared by all three are `PluginRunContext`, `PluginCommandOutput`, `PluginHealthStatus`, `PluginSourceRecord`, `PluginSourceBatchRequest`, `PluginSourceBatchResult`, `PluginChange`, `PluginPageRead`, `PluginTriageCandidate`, `PluginTriageRequest`, `PluginTriageDecision`, `PluginStagingItem`, `PluginManagedFile`, `PluginFolderEntry`, and `CommonConnectorConfig`. The C# setup error ends in `Exception` because that is the .NET rule for error types.

`src/plugin-sdk/sdk-parity.test.ts` checks these rules. It also runs the Python text and commented-JSON helpers on the same inputs as the TypeScript ones and compares the results. So a new method, type, or helper added to one SDK fails the tests until it is added to the others (or listed there with a reason).

### Members of `PluginRunContext` (C#)

- Run details: `RunId`, `PluginId`, `Command`, `DryRun`, `ProjectPath`, `Config`, `Prompts`, `Credentials`, `Input`, and `Trigger`.
- Status: `Progress(message, completed, total, stats)`, `Log(text, level)`, and `Heartbeat()`.
- Settings: `GetConfigString(key, fallback)`, `GetConfigInt(key, fallback)`, `GetConfigBool(key, fallback)`, and `ReadCursorUtcAsync(cursorProperty, lookbackDays, ct)`.
- `context.Wiki`: `ListAsync`, `ReadAsync`, `SearchAsync`, `GraphAsync`, `ReadinessAsync`, and `WriteMediaAsync`.
- `context.Models`: `GenerateAsync` and `DescribeImageAsync`, which return a `PluginModelResult`.
- `context.Changes`: `SubmitAsync`.
- `context.Index`: `RegisterAsync`.
- `context.Sources`: `SubmitAsync`, `StatusAsync`, and `TriageAsync` (pass a `PluginTriageRequest` for a prompt, mode or role).
- `context.Staging`: `ReadAsync`, `WriteAsync`, and `ListAsync`.
- `context.Attachments`: `ProcessAsync`.
- `context.Files`: `ReadAsync` and `WriteAsync`.
- `context.State`: `ReadAsync` and `WriteAsync`.

### Static helpers (C#)

- `ConnectorHelpers`: `ReadCommonConnectorConfig`, `NormalizeFolderEntries`, `ReadConfiguredFolders`, `RequireConfiguredFolders`, `RequireConfiguredFolder`, `DiscoverFoldersMatchingAsync`, `SplitCsvList`, `ParseSourceSubmitCounts`, and `SubmitConnectorBatchAsync`.
- `WikiTextHelpers`: `Slugify`, `ContentVersionHex`, `UpsertOwnedSection`, `UpsertHeaderOwnedSection`, and `StripOwnedSectionMarkers`.
- `CommentedJson`: `StripJsonComments`, `ParseCommentedJson<T>`, `ParseDocument`, `ExtractJsonComments`, `StringifyCommentedJson`, `FormatCommentBlock`, and `EnsureCommentHeaderOnRawJson`.

### Mail and Outlook base library (`plugins-dotnet/LlmWiki.Mail`)

If you are building a C# mail or calendar connector, `plugins-dotnet/LlmWiki.Mail` provides shared message normalization, thread grouping, digest formatting, and Outlook COM helpers used by `plugins-dotnet/LlmWiki.OutlookConnector`.

To build and test the C# plugins:

```powershell
pwsh -File scripts/build-dotnet-plugins.ps1
dotnet run --project plugins-dotnet/LlmWiki.PluginTests/LlmWiki.PluginTests.csproj -c Release
```

## Python SDK (`plugins-python/llm_wiki_plugin_sdk`)

The Python SDK needs Python 3.9 or newer and uses only the standard library, so a plugin needs no `pip install`.

### Entry point

```python
from llm_wiki_plugin_sdk import PluginCommandOutput, define_plugin, start_plugin_worker

def run(ctx):
    pages = ctx.wiki.list()
    ctx.progress("Counting pages", completed=len(pages), total=len(pages))
    return PluginCommandOutput(summary=f"Found {len(pages)} pages")

if __name__ == "__main__":
    start_plugin_worker(define_plugin({"run": run, "preview": run}))
```

In `plugin.json`, start the plugin with `"runtime": { "kind": "python", "executable": "python", "args": ["-u", "-s", "worker.py"] }`. Raise `PluginConfigurationError` when setup is missing, and check `ctx.signal.is_set()` inside long loops. After the user presses Stop, the next host call raises `PluginCancelledError`, which the SDK handles for you.

### Members

- `ctx.wiki`: `list`, `read`, `search`, `graph`, `readiness`, and `write_media`.
- `ctx.models`: `generate` and `describe_image`. `ctx.changes`: `submit`. `ctx.index`: `register`. `ctx.sources`: `submit`, `status`, and `triage` (pass a `PluginTriageRequest` for a prompt, mode or role). `ctx.trigger` says why the run started.
- `ctx.staging`: `read`, `write`, and `list`. `ctx.attachments`: `process`. `ctx.files`: `read` and `write`. `ctx.state`: `read` and `write`.
- Helpers: `read_common_connector_config`, `read_configured_folders`, `require_configured_folders`, `require_configured_folder`, `normalize_folder_entries`, `discover_folders_matching`, `split_csv_list`, `parse_source_submit_counts`, `submit_connector_batch`, `slugify`, `content_version_hex`, `upsert_owned_section`, `upsert_header_owned_section`, `strip_owned_section_markers`, and the commented-JSON functions (`parse_commented_json`, `stringify_commented_json`, `extract_json_comments`, `strip_json_comments`, `format_comment_block`, `ensure_comment_header_on_raw_json`).

### Packaging

LLM Wiki installs a plugin folder exactly as it is, so the SDK must sit next to `worker.py`. `node scripts/build-example-plugins.mjs` copies `plugins-python/llm_wiki_plugin_sdk` into every example whose `worker.py` imports it. That copy is ignored by git, so there is only one real copy of the SDK. See `examples/plugins/meeting-notes-python` for a complete connector.

### Testing

`llm_wiki_plugin_sdk.fake_plugin_host.FakePluginHost` runs a plugin over the real JSON-RPC protocol in memory, like `FakePluginHost` in C#:

```powershell
python -s -m unittest discover -s plugins-python/tests -v
```

The Vitest parity test also runs this suite, so `npm run quality` covers the Python SDK when Python is installed. When Python is missing, those checks are skipped.

## Other languages without an SDK

Any language can run as a plugin without an SDK as long as it reads one JSON-RPC 2.0 line at a time from standard input and writes one JSON-RPC 2.0 line at a time to standard output, flushing after every line. See `examples/plugins/reading-stats-python/worker.py` for a complete, minimal example written in plain Python with no SDK.
