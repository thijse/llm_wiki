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

        context.Progress($"Reading calendar meetings newer than {sinceUtc:yyyy-MM-dd HH:mm} UTC");
        var meetings = ExtractFixtureMeetingsIfProvided(context.Input, sinceUtc)
                       ?? _reader.ReadMeetingsSince(sinceUtc, cancellationToken);

        var rules = new CalendarFilterRules(skipSubjects, includeDeclined, common.DataClass);
        var records = CalendarGrouping.BuildSourceRecords(meetings, rules);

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
            nextState: meetings.Count > 0 ? new { lastStartUtc = checkpointIso } : null,
            ct: cancellationToken).ConfigureAwait(false);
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
