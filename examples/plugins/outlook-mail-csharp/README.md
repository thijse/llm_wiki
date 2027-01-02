# Outlook Mail Connector (C# Plugin)

Connects to Classic Outlook desktop on Windows via COM (`GetActiveObject`), groups conversations into deterministic monthly Markdown files (`mail/YYYY-MM/...`) and low-priority messages into weekly digests (`mail/digests/...`), and tracks its sync cursor through the host's checkpoint state. Outlook must normally be open. The opt-in **Open Classic Outlook when needed** setting starts `outlook.exe` when a sync begins and waits for its normal desktop session; it never closes Outlook afterward.

Use **Backfill Outlook mail** for intentional historical imports. Set **Historical import start date** to a date such as `2026-01-01`, then run that action. You can move the date earlier and run it again later to add older mail. The normal scheduled sync does not repeatedly scan the historical range. **Ongoing sync overlap (days)** controls only how much recent mail a normal sync rereads to catch delayed messages and keep conversations together. The general **First-sync lookback (days)** remains the fallback only when no historical date is set and there is no checkpoint yet.

Each fetched message is kept in the plugin's staging cache. When new mail arrives in a thread, the month's thread file is rebuilt from all cached messages of that thread, so earlier messages stay. Attachments are turned into text by the host (`attachments.process`, including Word, Excel, PowerPoint and PDF) and shown under their message; raw attachment bytes are not retained in the staging cache. Every message includes its Outlook EntryID, so attachment text can be traced back to the original message. Each thread file records your role in it (`role: input`, `output` or `both`). The **Re-render from cache** command rebuilds all files without touching Outlook, and **Open email in Outlook** opens a cited message.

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
3. **Suggested rules.** Repeated low-value automated threads may appear in the **Suggested mail rules** file under Settings. The connector needs three separate threads before suggesting a narrow exact-sender skip rule or a subject-prefix digest rule. It never changes active rules, never suggests a body rule, and never uses model text as a regular expression. Each suggestion offers several ways to match, narrowest first: the subject start all examples share, a sentence all their texts share, and all mail from the sender. You pick one and can edit its regular expression. While there are suggestions, the Review page shows a **Suggestions** tab with the evidence for each one: **Accept** adds the rule to **Mail rules**, **Dismiss** removes the suggestion. You can still refine an accepted rule in **Mail rules** afterwards. New rules only affect mail read after them. To apply them to mail imported earlier, use **Check and apply** on the same tab (or the **Apply mail rules to imported mail** command): it first shows how many thread files would be removed or rebuilt, and changes nothing until you confirm. Removed messages stay in the local copy; remove the rule and run **Re-render from cache** to bring them back.
