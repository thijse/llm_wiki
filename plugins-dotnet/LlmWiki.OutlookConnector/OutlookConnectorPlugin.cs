using System.Globalization;
using System.Text.Json;
using LlmWiki.Mail;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public sealed class OutlookConnectorPlugin : ILlmWikiPlugin
{
    private readonly IMailSourceReader _reader;

    public OutlookConnectorPlugin(IMailSourceReader? reader = null)
    {
        _reader = reader ?? new OutlookComMailReader();
    }

    public Task<HealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken)
    {
        return Task.FromResult(_reader.CheckHealth());
    }

    public async Task<PluginRunResult> ExecuteAsync(
        PluginRunContext context,
        CancellationToken cancellationToken)
    {
        var foldersRaw = context.GetConfigString("folders", "Inbox, Sent Items");
        var folders = foldersRaw
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .ToList();
        if (folders.Count == 0) folders.Add("Inbox");

        var lookbackDays = Math.Clamp(context.GetConfigInt("lookbackDays", 30), 1, 3650);
        var skipSenders = SplitCsv(context.GetConfigString("skipSenderPatterns", "noreply@, no-reply@, notifications@"));
        var digestSubjects = SplitCsv(context.GetConfigString("digestSubjectPatterns", "newsletter, digest, notification"));
        var dataClass = context.GetConfigString("dataClass", "internal");
        var useAiTriage = context.GetConfigBool("useAiTriage", false);

        var state = await context.ReadStateAsync(cancellationToken).ConfigureAwait(false);
        var sinceUtc = DateTimeOffset.UtcNow.AddDays(-lookbackDays);
        if (state.ValueKind == JsonValueKind.Object &&
            state.TryGetProperty("lastReceivedUtc", out var lastProp) &&
            lastProp.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(lastProp.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsedCursor))
        {
            sinceUtc = parsedCursor;
        }

        context.ReportProgress($"Reading messages newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
        var messages = ExtractFixtureMessagesIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMessagesSince(folders, sinceUtc, cancellationToken);

        if (useAiTriage && messages.Count > 0 && !context.DryRun)
        {
            messages = await FilterMessagesWithAiTriageAsync(context, messages, dataClass, cancellationToken)
                .ConfigureAwait(false);
        }

        var rules = new MailFilterRules(skipSenders, digestSubjects, dataClass);
        var records = MailGrouping.BuildSourceRecords(messages, rules);

        if (context.DryRun)
        {
            return new PluginRunResult(
                Summary: $"Preview: {messages.Count} new message(s) grouped into {records.Count} source file(s)",
                Stats: new Dictionary<string, double>
                {
                    ["messagesRead"] = messages.Count,
                    ["sourceFiles"] = records.Count
                });
        }

        var nextCursorUtc = messages.Count > 0
            ? messages.Max(m => m.ReceivedUtc)
            : sinceUtc;
        var checkpointIso = nextCursorUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        var accepted = 0;
        var unchanged = 0;
        if (records.Count > 0)
        {
            context.ReportProgress($"Submitting {records.Count} mail source record(s)", 1, 1);
            var batchResult = await context.SubmitSourcesAsync(
                new SourceBatchRequestDto(
                    Records: records,
                    Checkpoint: checkpointIso,
                    ListingMode: "cursor"),
                cancellationToken).ConfigureAwait(false);

            accepted = batchResult.Receipts.Count(r => r.Status is "accepted" or "waiting-for-project");
            unchanged = batchResult.Receipts.Count(r => r.Status == "unchanged");
        }

        if (messages.Count > 0)
        {
            await context.WriteStateAsync(
                new { lastReceivedUtc = checkpointIso },
                cancellationToken).ConfigureAwait(false);
        }

        return new PluginRunResult(
            Summary: messages.Count == 0
                ? "No new Outlook messages since last sync"
                : $"Synced {messages.Count} message(s): {accepted} new/updated source(s), {unchanged} unchanged",
            Stats: new Dictionary<string, double>
            {
                ["messagesRead"] = messages.Count,
                ["sourcesAccepted"] = accepted,
                ["sourcesUnchanged"] = unchanged
            });
    }

    private static async Task<IReadOnlyList<MailMessageItem>> FilterMessagesWithAiTriageAsync(
        PluginRunContext context,
        IReadOnlyList<MailMessageItem> messages,
        string dataClass,
        CancellationToken ct)
    {
        var promptTemplate = context.Prompts.TryGetValue("triage", out var custom) && !string.IsNullOrWhiteSpace(custom)
            ? custom
            : MailGrouping.DefaultTriagePrompt;
        var kept = new List<MailMessageItem>(messages.Count);

        foreach (var m in messages)
        {
            ct.ThrowIfCancellationRequested();
            var snippet = MailCleaner.CleanBody(m.BodyText);
            if (snippet.Length > 400) snippet = snippet[..400];
            var reply = await context.GenerateModelTextAsync(
                userPrompt: $"Subject: {m.Subject}\nSender: {m.SenderName} <{m.SenderEmail}>\nBody:\n{snippet}\n\nReply with one word: thread, digest, or skip.",
                systemPrompt: promptTemplate,
                role: "light",
                dataClass: dataClass,
                maxTokens: 20,
                ct: ct).ConfigureAwait(false);

            if (!reply.Trim().Equals("skip", StringComparison.OrdinalIgnoreCase))
            {
                kept.Add(m);
            }
        }
        return kept;
    }

    private static IReadOnlyList<MailMessageItem>? ExtractFixtureMessagesIfProvided(
        JsonElement input,
        DateTimeOffset sinceUtc)
    {
        if (input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("fixtureMessages", out var arr) ||
            arr.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var items = arr.Deserialize<List<MailMessageItem>>(new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true
        }) ?? new List<MailMessageItem>();

        return items.Where(m => m.ReceivedUtc > sinceUtc).ToList();
    }

    private static IReadOnlyList<string> SplitCsv(string raw) =>
        raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}
