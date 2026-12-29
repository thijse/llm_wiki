# Outlook Mail Connector (C# Plugin)

Connects to an already-running Classic Outlook desktop client on Windows via COM (`GetActiveObject`), groups conversations into deterministic monthly Markdown files (`mail/YYYY-MM/...`) and low-priority messages into weekly digests (`mail/digests/...`), and tracks its sync cursor through the host's checkpoint state.

Each fetched message is kept in the plugin's staging cache. When new mail arrives in a thread, the month's thread file is rebuilt from all cached messages of that thread, so earlier messages stay. Attachments are turned into text by the host (`attachments.process`, including Word, Excel, PowerPoint and PDF) and shown under their message. Each thread file records your role in it (`role: input`, `output` or `both`). Before submitting, the plugin sends each thread to the host's triage step with its bulk-mail headers, recipient count and attachment names. The **Re-render from cache** command rebuilds all files without touching Outlook, and **Open email in Outlook** opens a cited message.

Build with:

```powershell
pwsh -File scripts/build-dotnet-plugins.ps1
```

The C# source is structured in three reusable layers under `plugins-dotnet/`:
1. `LlmWiki.PluginSdk`: reusable C# JSON-RPC 2.0 plugin SDK, text/slug/hash helpers, and `FakePluginHost`.
2. `LlmWiki.Mail`: generic mail body cleaning, conversation grouping, monthly splitting, and weekly digest builder.
3. `LlmWiki.OutlookConnector`: Windows Classic Outlook COM reader and plugin entry point.
