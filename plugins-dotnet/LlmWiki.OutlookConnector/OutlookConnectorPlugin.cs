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
        var includeSubfolders = context.GetConfigBool("includeSubFolders", false);
        var startOutlookIfNeeded = context.GetConfigBool("startOutlookIfNeeded", false);
        var overlapDays = Math.Clamp(context.GetConfigInt("syncOverlapDays", 1), 0, 30);
        var isBackfill = context.Command.Equals("backfill", StringComparison.OrdinalIgnoreCase);

        var skipSenders = ConnectorHelpers.SplitCsvList(context.GetConfigString("skipSenderPatterns", "noreply@, no-reply@, notifications@"));
        var digestSubjects = ConnectorHelpers.SplitCsvList(context.GetConfigString("digestSubjectPatterns", "newsletter, digest, notification"));
        var historicalStartUtc = ReadHistoricalStartDate(context);
        var normalCursorUtc = isBackfill
            ? (DateTimeOffset?)null
            : await context.ReadCursorUtcAsync("lastReceivedUtc", common.LookbackDays, cancellationToken).ConfigureAwait(false);
        var sinceUtc = isBackfill
            ? historicalStartUtc ?? throw new PluginConfigurationException(
                "Choose a Historical import start date in Settings before running the Outlook mail backfill.")
            : normalCursorUtc!.Value.AddDays(-overlapDays);

        var noFetch = context.Command.Equals("re-render", StringComparison.OrdinalIgnoreCase) ||
                      (context.Input.ValueKind == JsonValueKind.Object &&
                       context.Input.TryGetProperty("noFetch", out var nf) &&
                       nf.ValueKind == JsonValueKind.True);

        var userRules = await ReadMailRulesAsync(context, cancellationToken).ConfigureAwait(false);
        var rules = new MailFilterRules(skipSenders, digestSubjects, common.DataClass, Rules: userRules);
        if (context.Command.Equals("apply-rules", StringComparison.OrdinalIgnoreCase))
        {
            return await ApplyRulesAsync(context, rules, userRules, common.UseAiTriage, cancellationToken).ConfigureAwait(false);
        }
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
            context.Progress($"Reading messages newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC{(includeSubfolders ? " from selected folders and their subfolders" : string.Empty)}");
            messages = ExtractFixtureMessagesIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMessagesSince(folders, sinceUtc, cancellationToken, includeSubfolders, startOutlookIfNeeded);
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
        var (records, decisions) = await TriageAsync(context, built, userRules, common.UseAiTriage, cancellationToken).ConfigureAwait(false);

        var newestFetchedUtc = messages.Count > 0 ? messages.Max(m => m.ReceivedUtc) : sinceUtc;
        // A backfill must not move the normal sync cursor backwards. If this is the first run, it establishes
        // the cursor at the newest fetched message so the following scheduled run starts from current mail.
        var existingCursorUtc = isBackfill
            ? await ReadStoredCursorUtcAsync(context, cancellationToken).ConfigureAwait(false)
            : null;
        var checkpointUtc = existingCursorUtc is { } existing && existing > newestFetchedUtc
            ? existing
            : newestFetchedUtc;
        var checkpointIso = checkpointUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);
        var nextState = !noFetch && messages.Count > 0
            ? new { lastReceivedUtc = checkpointIso }
            : null;

        if (!context.DryRun && !noFetch && built.Count > 0)
        {
            await UpdateRuleSuggestionsAsync(context, built, decisions, userRules, cancellationToken).ConfigureAwait(false);
        }

        return await ConnectorHelpers.SubmitConnectorBatchAsync(
            context,
            records: records,
            checkpoint: checkpointIso,
            itemLabel: "message",
            emptyLabel: isBackfill ? "Outlook message in the selected historical range" : "Outlook message",
            totalSourceItems: messages.Count,
            listingMode: "cursor",
            nextState: nextState,
            ct: cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Applies the current mail rules to all saved messages. Thread files that the rules now leave out entirely
    /// are removed from the wiki, threads that lose some messages are rebuilt, and newly digested messages go to
    /// their weekly digest. A dry run only counts what would change. Nothing is read from Outlook.
    /// </summary>
    private async Task<PluginCommandOutput> ApplyRulesAsync(
        PluginRunContext context,
        MailFilterRules rules,
        IReadOnlyList<MailRule> userRules,
        bool useAiTriage,
        CancellationToken ct)
    {
        context.Progress("Applying the mail rules to mail imported earlier");
        var cached = new List<MailMessageItem>();
        foreach (var item in await context.Staging.ListAsync(ct).ConfigureAwait(false))
        {
            var msg = item.Data.Deserialize<MailMessageItem>(PluginJson.Options);
            if (msg is not null) cached.Add(msg);
        }
        // Only files the wiki still has count; a thread that triage left out was never written.
        var everything = new MailFilterRules(Array.Empty<string>(), Array.Empty<string>(), rules.DataClass, rules.MaxBucketChars);
        var existing = new HashSet<string>(StringComparer.Ordinal);
        foreach (var b in MailGrouping.BuildSourceRecordsWithMessages(cached, everything))
        {
            if (!b.Record.Id.StartsWith("mail:", StringComparison.Ordinal)) continue;
            var status = await context.Sources.StatusAsync(b.Record.Id, ct).ConfigureAwait(false);
            if (status.TryGetProperty("accepted", out var acc) && acc.ValueKind == JsonValueKind.True) existing.Add(b.Record.Id);
        }
        var plan = MailGrouping.PlanRulesApply(cached, rules, existing);
        var removedMessages = plan.Removed.Sum(r => r.Messages.Count);
        var stats = new Dictionary<string, double>
        {
            ["threadsRemoved"] = plan.Removed.Count,
            ["threadsRebuilt"] = plan.Rebuilt.Count,
            ["messagesInRemovedThreads"] = removedMessages,
            ["messagesToDigest"] = plan.MovedToDigest,
        };
        foreach (var r in plan.Removed)
        {
            context.Log($"{(context.DryRun ? "Would remove" : "Removing")}: {r.Record.Title} ({r.Messages.Count} message(s))");
        }
        foreach (var r in plan.Rebuilt)
        {
            context.Log($"{(context.DryRun ? "Would rebuild" : "Rebuilding")} without the matching messages: {r.Record.Title}");
        }
        var counts = $"{plan.Removed.Count} thread file(s) removed, {plan.Rebuilt.Count} rebuilt, {plan.MovedToDigest} message(s) moved to the weekly digest";
        if (context.DryRun || (plan.Removed.Count == 0 && plan.Rebuilt.Count == 0))
        {
            return new PluginCommandOutput(
                Summary: plan.Removed.Count == 0 && plan.Rebuilt.Count == 0
                    ? "The mail rules change nothing in mail imported earlier"
                    : $"Preview: {counts}",
                Stats: stats);
        }

        var (rebuiltRecords, _) = await TriageAsync(context, plan.Rebuilt, userRules, useAiTriage, ct).ConfigureAwait(false);
        var keptIds = rebuiltRecords.Select(r => r.Id).ToHashSet(StringComparer.Ordinal);
        // A rebuilt thread that triage now leaves out is removed too, like a new thread it would not import.
        var deleted = plan.Removed.Select(r => r.Record.Id)
            .Concat(plan.Rebuilt.Select(r => r.Record.Id).Where(id => !keptIds.Contains(id)))
            .ToList();
        context.Progress($"Removing {deleted.Count} and updating {rebuiltRecords.Count + plan.Digests.Count} source file(s)", 1, 1);
        var result = await context.Sources.SubmitAsync(
            new PluginSourceBatchRequest(
                Records: rebuiltRecords.Concat(plan.Digests).ToList(),
                ListingMode: "cursor",
                DeletedIds: deleted),
            ct).ConfigureAwait(false);
        return new PluginCommandOutput(
            Summary: $"Applied the mail rules: {counts}. {result.DeletedPaths?.Count ?? 0} file(s) removed from the wiki.",
            Stats: stats);
    }

    /// <summary>
    /// Triage: the rules already left out known noise. The host hides secrets, drops bulk mail, reuses earlier
    /// verdicts and, when AI filtering is on, asks the model with this plugin's prompt. The plugin's own weekly
    /// digests are already a summary, so they skip triage. Returns the records to submit and the decisions.
    /// </summary>
    private static async Task<(IReadOnlyList<PluginSourceRecord> Records, IReadOnlyList<PluginTriageDecision> Decisions)> TriageAsync(
        PluginRunContext context,
        IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> built,
        IReadOnlyList<MailRule> userRules,
        bool useAiTriage,
        CancellationToken cancellationToken)
    {
        var rawRecords = built.Select(b => b.Record).ToList();
        IReadOnlyList<PluginSourceRecord> records = rawRecords;
        IReadOnlyList<PluginTriageDecision> decisions = Array.Empty<PluginTriageDecision>();
        var toTriage = built.Where(b => !IsDigest(b.Record)).ToList();
        if (toTriage.Count > 0 && !context.DryRun)
        {
            var candidates = toTriage.Select(b =>
            {
                var r = b.Record;
                var facts = MailGrouping.TriageFacts(b.Messages);
                var notes = (facts.Signals ?? Array.Empty<string>()).Concat(MailRules.KeepNotes(b.Messages, userRules)).ToList();
                return new PluginTriageCandidate(
                    Id: r.Id,
                    Title: r.Title,
                    Content: r.Content,
                    TriageText: MailGrouping.TriageText(b.Messages),
                    Date: r.Date,
                    RelativePath: r.RelativePath,
                    DataClass: r.DataClass,
                    Tags: r.Tags,
                    People: r.People,
                    Headers: facts.Headers,
                    RecipientCount: facts.RecipientCount,
                    MessageCount: facts.MessageCount,
                    AttachmentCount: facts.AttachmentCount,
                    AttachmentNames: facts.AttachmentNames,
                    Group: facts.Group,
                    Facts: notes.Count > 0 ? notes : null,
                    DigestLine: MailGrouping.DigestLine(b.Messages));
            }).ToList();

            decisions = await context.Sources.TriageAsync(
                new PluginTriageRequest(candidates, useAiTriage, PromptId: "triage"),
                cancellationToken).ConfigureAwait(false);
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
                // Attachments the model judged not worth keeping are left out of the thread file.
                var dropped = (dec.Verdict.AttachmentNotes ?? Array.Empty<PluginTriageAttachmentNote>())
                    .Where(a => !a.Keep).Select(a => a.Name).ToList();
                redacted = MailGrouping.RemoveAttachmentSections(redacted, dropped);
                var content = MailGrouping.InsertAfterHeading(redacted, dec.InShortBlock);
                // People the model found in the text (for example named in a message) join the participants,
                // so the people directory and the name resolver see them too.
                var people = (rec.People ?? Array.Empty<string>())
                    .Concat(dec.Verdict.People ?? Array.Empty<string>())
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .ToList();
                filtered.Add(rec with { Content = content, People = people.Count > 0 ? people : rec.People });
            }
            records = filtered;
        }
        return (records, decisions);
    }

    /// <summary>Reads the optional calendar date that defines an explicit historical mail import.</summary>
    private static DateTimeOffset? ReadHistoricalStartDate(PluginRunContext context)
    {
        var text = context.GetConfigString("historicalStartDate").Trim();
        if (string.IsNullOrEmpty(text)) return null;
        if (DateOnly.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
        {
            return new DateTimeOffset(date.ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc));
        }
        throw new PluginConfigurationException(
            "Historical import start date must use YYYY-MM-DD, for example 2026-01-01.");
    }

    /// <summary>Reads the existing normal-sync cursor without falling back to an arbitrary historical date.</summary>
    private static async Task<DateTimeOffset?> ReadStoredCursorUtcAsync(PluginRunContext context, CancellationToken ct)
    {
        var state = await context.State.ReadAsync(ct).ConfigureAwait(false);
        if (state.ValueKind == JsonValueKind.Object &&
            state.TryGetProperty("lastReceivedUtc", out var cursor) &&
            cursor.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(cursor.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed))
        {
            return parsed;
        }
        return null;
    }

    /// <summary>
    /// Stores repeated, conservative filter observations in a separate managed file. The suggested rules have no
    /// effect until the user accepts one on the Review page (or copies it into Mail rules), so one model verdict
    /// cannot hide mail.
    /// </summary>
    private static async Task UpdateRuleSuggestionsAsync(
        PluginRunContext context,
        IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> built,
        IReadOnlyList<PluginTriageDecision> decisions,
        IReadOnlyList<MailRule> activeRules,
        CancellationToken ct)
    {
        var file = await context.Files.ReadAsync("mail-rule-suggestions", ct).ConfigureAwait(false);
        var byId = decisions.ToDictionary(decision => decision.Id, StringComparer.Ordinal);
        var suggestions = MailRuleSuggestions.Update(file.Data, built, byId, activeRules);
        await context.Files.WriteAsync("mail-rule-suggestions", new { suggestions }, ct).ConfigureAwait(false);
    }

    /// <summary>True for the plugin's own weekly digest records.</summary>
    private static bool IsDigest(PluginSourceRecord r) => r.Id.StartsWith("mail-digest:", StringComparison.Ordinal);

    /// <summary>
    /// Reads the user's mail rules file. When the host cannot give it (an older host, or no project), the built-in
    /// defaults apply, so a sync never fails because of the rules file.
    /// </summary>
    private static async Task<IReadOnlyList<MailRule>> ReadMailRulesAsync(PluginRunContext context, CancellationToken ct)
    {
        try
        {
            var file = await context.Files.ReadAsync("mail-rules", ct).ConfigureAwait(false);
            return MailRules.Parse(file.Data);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            context.Log($"Mail rules file could not be read, using the built-in rules: {ex.Message}", "warn");
            return MailRules.Defaults;
        }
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
