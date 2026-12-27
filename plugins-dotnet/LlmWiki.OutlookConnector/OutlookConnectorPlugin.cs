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
        var common = context.GetCommonConnectorConfig();
        var folders = PluginRunContext.SplitCsvList(context.GetConfigString("folders", "Inbox, Sent Items")).ToList();
        if (folders.Count == 0) folders.Add("Inbox");

        var skipSenders = PluginRunContext.SplitCsvList(context.GetConfigString("skipSenderPatterns", "noreply@, no-reply@, notifications@"));
        var digestSubjects = PluginRunContext.SplitCsvList(context.GetConfigString("digestSubjectPatterns", "newsletter, digest, notification"));

        var sinceUtc = await context.ReadCursorUtcAsync("lastReceivedUtc", common.LookbackDays, cancellationToken)
            .ConfigureAwait(false);

        context.ReportProgress($"Reading messages newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
        var messages = ExtractFixtureMessagesIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMessagesSince(folders, sinceUtc, cancellationToken);

        if (common.UseAiTriage && messages.Count > 0 && !context.DryRun)
        {
            messages = await FilterMessagesWithAiTriageAsync(context, messages, common.DataClass, common.ModelRole, cancellationToken)
                .ConfigureAwait(false);
        }

        var rules = new MailFilterRules(skipSenders, digestSubjects, common.DataClass);
        var records = MailGrouping.BuildSourceRecords(messages, rules);

        var nextCursorUtc = messages.Count > 0 ? messages.Max(m => m.ReceivedUtc) : sinceUtc;
        var checkpointIso = nextCursorUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        return await context.SubmitConnectorBatchAsync(
            records: records,
            checkpoint: checkpointIso,
            itemLabel: "message",
            emptyLabel: "Outlook message",
            totalSourceItems: messages.Count,
            listingMode: "cursor",
            nextState: messages.Count > 0 ? new { lastReceivedUtc = checkpointIso } : null,
            ct: cancellationToken).ConfigureAwait(false);
    }

    private static async Task<IReadOnlyList<MailMessageItem>> FilterMessagesWithAiTriageAsync(
        PluginRunContext context,
        IReadOnlyList<MailMessageItem> messages,
        string dataClass,
        string modelRole,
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
                role: modelRole,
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
}
