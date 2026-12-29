# C# plugins

SDK reference: the C# section of `docs/plugins/sdks-and-libraries.md`.

## Projects

The code lives in `plugins-dotnet/`. Projects reference each other in one direction only:

1. `LlmWiki.PluginSdk`: the SDK. It references no other project here.
2. Shared libraries, such as `LlmWiki.Mail`. They may reference the SDK.
3. Plugin programs, such as `LlmWiki.OutlookConnector`. They may reference the SDK and the libraries.
4. `LlmWiki.PluginTests`: the tests, which reference all of them.

The projects use nullable reference types and treat warnings as errors. Fix warnings; don't suppress them.

## Starting point

- Example: `examples/plugins/outlook-meetings-csharp` (manifest, settings, prompts), with its code in `plugins-dotnet/LlmWiki.OutlookConnector`.
- Runtime in `plugin.json`: `{ "kind": "process", "executable": "bin/<Program>.exe", "args": [...] }`. One program can serve several plugins: `LlmWiki.OutlookConnector` picks the plugin from a `--mode` argument in `Program.cs`.

## Code

- A plugin implements `ILlmWikiPlugin` (`CheckHealthAsync` and `ExecuteAsync`). `Program.cs` runs it with `await new PluginWorkerHost(plugin).RunAsync()`.
- Pass the `CancellationToken` on to every async call and check it in loops. Check `context.DryRun` before anything that changes data.
- Report with `context.Progress(...)` and `context.Log(...)`. Never write to `Console.Out`: standard output carries the protocol.
- Put access to outside systems behind an interface, as the `I...Reader` interfaces in `LlmWiki.OutlookConnector` do, so tests can use a fake.
- Logic that more than one plugin needs goes in a library project, not in a plugin program.

## Test

- `FakePluginHost` (in the SDK) runs a plugin over the real protocol in memory.
- `LlmWiki.PluginTests` is a console program (`Program.cs`) that also checks `src/plugin-sdk/shared-sdk-cases.json`. Add your cases there. Run it with `dotnet run --project plugins-dotnet/LlmWiki.PluginTests -c Release`.
- `npm run quality` also runs it through `src/plugin-sdk/sdk-parity.test.ts` when the .NET SDK is installed.

## Build

- `pwsh -File scripts/build-dotnet-plugins.ps1` runs the tests and publishes the programs into `examples/plugins/*-csharp/bin`. Add a new plugin program there. That `bin` folder is generated; don't edit it.
- Publish with `-p:PublishReadyToRun=false`, as the script does.
