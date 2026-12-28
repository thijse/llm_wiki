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

    public Task<PluginHealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken)
    {
        return Task.FromResult(_reader.CheckHealth());
    }

    public async Task<PluginCommandOutput> ExecuteAsync(
        PluginRunContext context,
        CancellationToken cancellationToken)
    {
        if (context.Command.Equals("open-mail", StringComparison.OrdinalIgnoreCase))
        {
            var entryId = context.Input.ValueKind == JsonValueKind.Object &&
                          context.Input.TryGetProperty("entryId", out var eid)
                ? eid.GetString()
                : null;
            var msgId = context.Input.ValueKind == JsonValueKind.Object &&
                        context.Input.TryGetProperty("messageId", out var mid)
                ? mid.GetString()
                : null;
            var opened = _reader.OpenMail(entryId, msgId);
            return new PluginCommandOutput(
                Summary: opened ? "Opened email in Classic Outlook" : "Could not locate email in Classic Outlook",
                NeedsAttention: opened ? null : "Provide an EntryID from a synced email to open it in Classic Outlook.");
        }

        var common = ConnectorHelpers.ReadCommonConnectorConfig(context);
        var folders = ConnectorHelpers.SplitCsvList(context.GetConfigString("folders", "Inbox, Sent Items")).ToList();
        if (folders.Count == 0) folders.Add("Inbox");

        var skipSenders = ConnectorHelpers.SplitCsvList(context.GetConfigString("skipSenderPatterns", "noreply@, no-reply@, notifications@"));
        var digestSubjects = ConnectorHelpers.SplitCsvList(context.GetConfigString("digestSubjectPatterns", "newsletter, digest, notification"));

        var sinceUtc = await context.ReadCursorUtcAsync("lastReceivedUtc", common.LookbackDays, cancellationToken)
            .ConfigureAwait(false);

        var noFetch = context.Command.Equals("re-render", StringComparison.OrdinalIgnoreCase) ||
                      (context.Input.ValueKind == JsonValueKind.Object &&
                       context.Input.TryGetProperty("noFetch", out var nf) &&
                       nf.ValueKind == JsonValueKind.True);

        var rules = new MailFilterRules(skipSenders, digestSubjects, common.DataClass);
        IReadOnlyList<MailMessageItem> messages;
        IReadOnlyList<MailMessageItem> renderMessages;
        if (noFetch)
        {
            context.Progress("Re-rendering Outlook mail from local staging cache");
            var staged = await context.Staging.ListAsync(cancellationToken).ConfigureAwait(false);
            var list = new List<MailMessageItem>();
            foreach (var item in staged)
            {
                var msg = item.Data.Deserialize<MailMessageItem>(PluginJson.Options);
                if (msg is not null) list.Add(msg);
            }
            messages = list;
            renderMessages = list;
        }
        else
        {
            context.Progress($"Reading messages newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
            messages = ExtractFixtureMessagesIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMessagesSince(folders, sinceUtc, cancellationToken);
            if (!context.DryRun)
            {
                messages = await ProcessAttachmentsAsync(context, messages, common.DataClass, cancellationToken)
                    .ConfigureAwait(false);
            }

            var cached = new List<MailMessageItem>();
            if (messages.Count > 0)
            {
                foreach (var item in await context.Staging.ListAsync(cancellationToken).ConfigureAwait(false))
                {
                    var msg = item.Data.Deserialize<MailMessageItem>(PluginJson.Options);
                    if (msg is not null) cached.Add(msg);
                }
            }
            renderMessages = MailGrouping.SelectAffectedMessages(cached, messages, rules);

            if (!context.DryRun && messages.Count > 0)
            {
                foreach (var m in messages)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var cacheId = !string.IsNullOrWhiteSpace(m.InternetMessageId) ? m.InternetMessageId : m.EntryId;
                    // The cache keeps the processed attachment text, not the raw bytes.
                    var stripped = m with
                    {
                        Attachments = m.Attachments?.Select(a => a with { Bytes = null }).ToList(),
                    };
                    await context.Staging.WriteAsync(
                        cacheId,
                        stripped,
                        messageCount: 1,
                        attachmentCount: m.Attachments?.Count ?? 0,
                        latestIso: m.ReceivedUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture),
                        ct: cancellationToken).ConfigureAwait(false);
                }
            }
        }

        var built = MailGrouping.BuildSourceRecordsWithMessages(renderMessages, rules);
        var rawRecords = built.Select(b => b.Record).ToList();

        // Run shared multi-stage triage (redaction, bulk-mail pre-filter, Stage 1/2/3 + In short).
        IReadOnlyList<PluginSourceRecord> records = rawRecords;
        if (rawRecords.Count > 0 && !context.DryRun)
        {
            var candidates = built.Select(b =>
            {
                var r = b.Record;
                var facts = MailGrouping.TriageFacts(b.Messages);
                return new PluginTriageCandidate(
                    Id: r.Id,
                    Title: r.Title,
                    Content: r.Content,
                    Date: r.Date,
                    RelativePath: r.RelativePath,
                    DataClass: r.DataClass,
                    Tags: r.Tags,
                    People: r.People,
                    Headers: facts.Headers,
                    RecipientCount: facts.RecipientCount,
                    MessageCount: facts.MessageCount,
                    AttachmentCount: facts.AttachmentCount,
                    AttachmentNames: facts.AttachmentNames);
            }).ToList();

            var decisions = await context.Sources.TriageAsync(candidates, common.UseAiTriage, cancellationToken)
                .ConfigureAwait(false);
            var byId = decisions.ToDictionary(d => d.Id, StringComparer.Ordinal);

            var filtered = new List<PluginSourceRecord>(rawRecords.Count);
            foreach (var rec in rawRecords)
            {
                if (!byId.TryGetValue(rec.Id, out var dec))
                {
                    filtered.Add(rec);
                    continue;
                }
                // "low" items were added to the weekly triage digest by the host.
                if (dec.Action is "skip" or "inbox" or "low") continue;
                var redacted = string.IsNullOrEmpty(dec.RedactedContent) ? rec.Content : dec.RedactedContent;
                var content = !string.IsNullOrWhiteSpace(dec.InShortBlock) ? $"{dec.InShortBlock}\n\n{redacted}" : redacted;
                filtered.Add(rec with { Content = content });
            }
            records = filtered;
        }

        var nextCursorUtc = messages.Count > 0 ? messages.Max(m => m.ReceivedUtc) : sinceUtc;
        var checkpointIso = nextCursorUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        return await ConnectorHelpers.SubmitConnectorBatchAsync(
            context,
            records: records,
            checkpoint: checkpointIso,
            itemLabel: "message",
            emptyLabel: "Outlook message",
            totalSourceItems: messages.Count,
            listingMode: "cursor",
            nextState: !noFetch && messages.Count > 0 ? new { lastReceivedUtc = checkpointIso } : null,
            ct: cancellationToken).ConfigureAwait(false);
    }

    private static async Task<IReadOnlyList<MailMessageItem>> ProcessAttachmentsAsync(
        PluginRunContext context,
        IReadOnlyList<MailMessageItem> messages,
        string dataClass,
        CancellationToken ct)
    {
        var result = new List<MailMessageItem>(messages.Count);
        foreach (var m in messages)
        {
            if (m.Attachments is not { Count: > 0 })
            {
                result.Add(m);
                continue;
            }
            var processed = new List<MailAttachmentItem>(m.Attachments.Count);
            foreach (var att in m.Attachments)
            {
                ct.ThrowIfCancellationRequested();
                var res = await context.Attachments.ProcessAsync(
                    att.Name, att.Bytes, att.TextContent, att.MimeType, dataClass, ct).ConfigureAwait(false);
                processed.Add(att with { Summary = res.Keep ? res.Summary : null });
            }
            result.Add(m with { Attachments = processed });
        }
        return result;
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
