using System.Globalization;
using System.Text.Json;
using LlmWiki.Mail;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public sealed class OutlookMeetingsPlugin : ILlmWikiPlugin
{
    private readonly ICalendarSourceReader _reader;

    public OutlookMeetingsPlugin(ICalendarSourceReader? reader = null)
    {
        _reader = reader ?? new OutlookComCalendarReader();
    }

    public Task<PluginHealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken)
    {
        return Task.FromResult(_reader.CheckHealth());
    }

    public async Task<PluginCommandOutput> ExecuteAsync(
        PluginRunContext context,
        CancellationToken cancellationToken)
    {
        var common = ConnectorHelpers.ReadCommonConnectorConfig(context);
        var skipSubjects = ConnectorHelpers.SplitCsvList(context.GetConfigString("skipSubjectPatterns", "Canceled:, Out of Office, Focus Time"));
        var includeDeclined = context.GetConfigBool("includeDeclined", false);

        var sinceUtc = await context.ReadCursorUtcAsync("lastStartUtc", common.LookbackDays, cancellationToken)
            .ConfigureAwait(false);

        var rules = new CalendarFilterRules(
            skipSubjects,
            includeDeclined,
            common.DataClass,
            SkipPrivate: !context.GetConfigBool("includePrivate", false),
            MaxInviteesUnlessAttending: Math.Max(0, context.GetConfigInt("maxInviteesUnlessAttending", 30)));
        var noFetch = context.Command.Equals("re-render", StringComparison.OrdinalIgnoreCase);
        var cached = new List<CalendarMeetingItem>();
        foreach (var item in await context.Staging.ListAsync(cancellationToken).ConfigureAwait(false))
        {
            var m = item.Data.Deserialize<CalendarMeetingItem>(PluginJson.Options);
            if (m is not null) cached.Add(m);
        }

        IReadOnlyList<CalendarMeetingItem> meetings;
        IReadOnlyList<CalendarMeetingItem> renderMeetings;
        if (noFetch)
        {
            context.Progress("Re-rendering Outlook meetings from local staging cache");
            meetings = cached;
            renderMeetings = cached;
        }
        else
        {
            context.Progress($"Reading calendar meetings newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
            meetings = ExtractFixtureMeetingsIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMeetingsSince(sinceUtc, cancellationToken);
            // Months before the previous one are closed: a late calendar edit there does not rewrite them.
            var now = DateTimeOffset.UtcNow;
            var closedBefore = new DateTimeOffset(now.Year, now.Month, 1, 0, 0, 0, TimeSpan.Zero).AddMonths(-1);
            renderMeetings = CalendarGrouping.SelectAffectedMeetings(cached, meetings, closedBefore);
            if (!context.DryRun)
            {
                foreach (var m in meetings)
                {
                    await context.Staging.WriteAsync(
                        m.EntryId,
                        m,
                        latestIso: m.StartUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture),
                        ct: cancellationToken).ConfigureAwait(false);
                }
            }
        }

        var records = await TriageAsync(
            context, CalendarGrouping.BuildSourceRecords(renderMeetings, rules), common.UseAiTriage, cancellationToken)
            .ConfigureAwait(false);

        var nextCursorUtc = meetings.Count > 0 ? meetings.Max(m => m.StartUtc) : sinceUtc;
        var checkpointIso = nextCursorUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        return await ConnectorHelpers.SubmitConnectorBatchAsync(
            context,
            records: records,
            checkpoint: checkpointIso,
            itemLabel: "meeting",
            emptyLabel: "Outlook meeting",
            totalSourceItems: meetings.Count,
            listingMode: "cursor",
            nextState: !noFetch && meetings.Count > 0 ? new { lastStartUtc = checkpointIso } : null,
            ct: cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Sends meeting files to the host's triage step with this plugin's prompt. The monthly file of short
    /// meetings is already a summary, so it skips triage. Kept files get the "In short" block on top.
    /// </summary>
    private static async Task<IReadOnlyList<PluginSourceRecord>> TriageAsync(
        PluginRunContext context,
        IReadOnlyList<PluginSourceRecord> records,
        bool useAi,
        CancellationToken ct)
    {
        var toTriage = records.Where(r => !r.Id.StartsWith("meetings-short:", StringComparison.Ordinal)).ToList();
        if (toTriage.Count == 0 || context.DryRun) return records;
        var candidates = toTriage.Select(r => new PluginTriageCandidate(
            Id: r.Id,
            Title: r.Title,
            Content: r.Content,
            TriageText: CalendarGrouping.TriageText(r.Content),
            Date: r.Date,
            RelativePath: r.RelativePath,
            DataClass: r.DataClass,
            Tags: r.Tags,
            People: r.People,
            MessageCount: CalendarGrouping.OccurrenceCount(r.Content),
            DigestLine: r.Title)).ToList();
        var decisions = await context.Sources.TriageAsync(
            new PluginTriageRequest(candidates, useAi, PromptId: "triage"), ct).ConfigureAwait(false);
        var byId = decisions.ToDictionary(d => d.Id, StringComparer.Ordinal);
        var kept = new List<PluginSourceRecord>(records.Count);
        foreach (var r in records)
        {
            if (!byId.TryGetValue(r.Id, out var d))
            {
                kept.Add(r);
                continue;
            }
            // "low" items were added to the weekly triage digest by the host.
            if (d.Action is "skip" or "inbox" or "low") continue;
            var body = string.IsNullOrEmpty(d.RedactedContent) ? r.Content : d.RedactedContent;
            kept.Add(r with { Content = string.IsNullOrWhiteSpace(d.InShortBlock) ? body : $"{d.InShortBlock}\n\n{body}" });
        }
        return kept;
    }

    private static IReadOnlyList<CalendarMeetingItem>? ExtractFixtureMeetingsIfProvided(
        JsonElement input,
        DateTimeOffset sinceUtc)
    {
        if (input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("fixtureMeetings", out var arr) ||
            arr.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var items = arr.Deserialize<List<CalendarMeetingItem>>(new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true
        }) ?? new List<CalendarMeetingItem>();

        return items.Where(m => m.StartUtc > sinceUtc).ToList();
    }
}
