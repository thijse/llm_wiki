# Outlook Mail Connector (C# Plugin)

Connects to an already-running Classic Outlook desktop client on Windows via COM (`GetActiveObject`), groups conversations into deterministic monthly Markdown files (`mail/YYYY-MM/...`) and low-priority messages into weekly digests (`mail/digests/...`), and tracks its sync cursor through the host's checkpoint state.

Each fetched message is kept in the plugin's staging cache. When new mail arrives in a thread, the month's thread file is rebuilt from all cached messages of that thread, so earlier messages stay. Attachments are turned into text by the host (`attachments.process`, including Word, Excel, PowerPoint and PDF) and shown under their message. Each thread file records your role in it (`role: input`, `output` or `both`). The **Re-render from cache** command rebuilds all files without touching Outlook, and **Open email in Outlook** opens a cited message.

Build with:

```powershell
pwsh -File scripts/build-dotnet-plugins.ps1
```

The C# source is structured in three reusable layers under `plugins-dotnet/`:
1. `LlmWiki.PluginSdk`: reusable C# JSON-RPC 2.0 plugin SDK, text/slug/hash helpers, and `FakePluginHost`.
2. `LlmWiki.Mail`: generic mail body cleaning, conversation grouping, monthly splitting, and weekly digest builder.
3. `LlmWiki.OutlookConnector`: Windows Classic Outlook COM reader and plugin entry point.

## Filtering mail

Mail goes through two filters before it becomes a source.

1. **Rules (no AI).** The mail rules file (`.llm-wiki/mail-rules.json`, editable under Settings) leaves out calendar replies, automatic replies, delivery reports and read receipts. Add your own rules to leave out a sender, send a subject to the weekly digest, or mark a topic you always want kept. The `Skipped sender patterns` and `Weekly digest subject patterns` settings still work as before. The cleaner removes quoted earlier messages (but keeps the text of a forward), disclaimers, "external sender" banners, "Sent from my phone" lines and invisible characters.
2. **Triage.** Each remaining thread goes to the host's triage step with a short view of the thread (one `Sender: text` line per message), signs of mass mail (`List-Unsubscribe`, `List-Id`, `Precedence`, `Auto-Submitted`), the sender as a group key, and the notes of matching keep rules. With **Filter items with AI** on, the model uses this plugin's triage prompt (editable under Settings). Threads worth a page are submitted, with a short "In short" block at the top; others become one line in a weekly digest or are left out. Attachments the model judged not worth keeping are left out of the thread, and people the model found are added to the thread's `people`.
