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

    public Task<HealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken)
    {
        return Task.FromResult(_reader.CheckHealth());
    }

    public async Task<PluginRunResult> ExecuteAsync(
        PluginRunContext context,
        CancellationToken cancellationToken)
    {
        var lookbackDays = Math.Clamp(context.GetConfigInt("lookbackDays", 30), 1, 3650);
        var skipSubjects = SplitCsv(context.GetConfigString("skipSubjectPatterns", "Canceled:, Out of Office, Focus Time"));
        var includeDeclined = context.GetConfigBool("includeDeclined", false);
        var dataClass = context.GetConfigString("dataClass", "internal");

        var state = await context.ReadStateAsync(cancellationToken).ConfigureAwait(false);
        var sinceUtc = DateTimeOffset.UtcNow.AddDays(-lookbackDays);
        if (state.ValueKind == JsonValueKind.Object &&
            state.TryGetProperty("lastStartUtc", out var lastProp) &&
            lastProp.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(lastProp.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsedCursor))
        {
            sinceUtc = parsedCursor;
        }

        context.ReportProgress($"Reading calendar meetings newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
        var meetings = ExtractFixtureMeetingsIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMeetingsSince(sinceUtc, cancellationToken);

        var rules = new CalendarFilterRules(skipSubjects, includeDeclined, dataClass);
        var records = CalendarGrouping.BuildSourceRecords(meetings, rules);

        if (context.DryRun)
        {
            return new PluginRunResult(
                Summary: $"Preview: {meetings.Count} meeting(s) grouped into {records.Count} source file(s)",
                Stats: new Dictionary<string, double>
                {
                    ["meetingsRead"] = meetings.Count,
                    ["sourceFiles"] = records.Count
                });
        }

        var nextCursorUtc = meetings.Count > 0
            ? meetings.Max(m => m.StartUtc)
            : sinceUtc;
        var checkpointIso = nextCursorUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

        var accepted = 0;
        var unchanged = 0;
        if (records.Count > 0)
        {
            context.ReportProgress($"Submitting {records.Count} meeting source record(s)", 1, 1);
            var batchResult = await context.SubmitSourcesAsync(
                new SourceBatchRequestDto(
                    Records: records,
                    Checkpoint: checkpointIso,
                    ListingMode: "cursor"),
                cancellationToken).ConfigureAwait(false);

            accepted = batchResult.Receipts.Count(r => r.Status is "accepted" or "waiting-for-project");
            unchanged = batchResult.Receipts.Count(r => r.Status == "unchanged");
        }

        if (meetings.Count > 0)
        {
            await context.WriteStateAsync(
                new { lastStartUtc = checkpointIso },
                cancellationToken).ConfigureAwait(false);
        }

        return new PluginRunResult(
            Summary: meetings.Count == 0
                ? "No new Outlook meetings since last sync"
                : $"Synced {meetings.Count} meeting(s): {accepted} new/updated source(s), {unchanged} unchanged",
            Stats: new Dictionary<string, double>
            {
                ["meetingsRead"] = meetings.Count,
                ["sourcesAccepted"] = accepted,
                ["sourcesUnchanged"] = unchanged
            });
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

    private static IReadOnlyList<string> SplitCsv(string raw) =>
        raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}
