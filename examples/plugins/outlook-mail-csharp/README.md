# Outlook Mail Connector (C# Plugin)

Connects to an already-running Classic Outlook desktop client on Windows via COM (`GetActiveObject`), groups conversations into deterministic monthly Markdown files (`mail/YYYY-MM/...`) and low-priority messages into weekly digests (`mail/digests/...`), and tracks its sync cursor through the host's checkpoint state.

Build with:

```powershell
pwsh -File scripts/build-dotnet-plugins.ps1
```

The C# source is structured in three reusable layers under `plugins-dotnet/`:
1. `LlmWiki.PluginSdk` — reusable C# JSON-RPC 2.0 plugin SDK, text/slug/hash helpers, and `FakePluginHost`.
2. `LlmWiki.Mail` — generic mail body cleaning, conversation grouping, monthly splitting, and weekly digest builder.
3. `LlmWiki.OutlookConnector` — Windows Classic Outlook COM reader and plugin entry point.
