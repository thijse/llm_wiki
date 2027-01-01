using System.Globalization;
using System.Text;
using LlmWiki.PluginSdk;

namespace LlmWiki.Mail;

public sealed record CalendarMeetingItem(
    string EntryId,
    string? SeriesKey,
    string Subject,
    string OrganizerName,
    string OrganizerEmail,
    IReadOnlyList<string> Attendees,
    string ResponseStatus,
    bool IsRecurring,
    DateTimeOffset StartUtc,
    DateTimeOffset EndUtc,
    string Location,
    string BodyText,
    /// <summary>True when the meeting is marked private or confidential in the calendar.</summary>
    bool IsPrivate = false);

public sealed record CalendarFilterRules(
    IReadOnlyList<string> SkipSubjectPatterns,
    bool IncludeDeclined = false,
    string DataClass = "internal",
    /// <summary>Leave out meetings marked private or confidential.</summary>
    bool SkipPrivate = true,
    /// <summary>
    /// A meeting with more invitees than this is kept only when you organised or accepted it; large
    /// invitations you did not answer are usually announcements. 0 keeps all.
    /// </summary>
    int MaxInviteesUnlessAttending = 30);

public static class CalendarGrouping
{
    public static IReadOnlyList<PluginSourceRecord> BuildSourceRecords(
        IEnumerable<CalendarMeetingItem> meetings,
        CalendarFilterRules rules)
    {
        var filtered = new List<CalendarMeetingItem>();
        foreach (var item in meetings)
        {
            if (!rules.IncludeDeclined &&
                string.Equals(item.ResponseStatus, "declined", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (MatchesAny(item.Subject, rules.SkipSubjectPatterns))
            {
                continue;
            }
            if (!IsKeptByRules(item, rules)) continue;

            filtered.Add(item);
        }

        var results = new List<PluginSourceRecord>();
        var recurring = filtered.Where(m => m.IsRecurring).ToList();
        var oneOff = filtered.Where(m => !m.IsRecurring).ToList();

        // 1. Recurring meetings are grouped by series + quarter so one series does not create dozens of pages.
        var bySeriesQuarter = recurring
            .GroupBy(m =>
            {
                var normSubj = MailCleaner.NormalizeSubject(m.Subject);
                var series = !string.IsNullOrWhiteSpace(m.SeriesKey)
                    ? m.SeriesKey!.Trim()
                    : normSubj.ToLowerInvariant();
                var quarter = QuarterKey(m.StartUtc.UtcDateTime);
                return (series, normSubj, quarter);
            })
            .OrderBy(g => g.Key.quarter, StringComparer.Ordinal)
            .ThenBy(g => g.Key.series, StringComparer.Ordinal);

        foreach (var group in bySeriesQuarter)
        {
            var ordered = group
                .OrderBy(m => m.StartUtc)
                .ThenBy(m => m.EntryId, StringComparer.Ordinal)
                .ToList();
            if (ordered.Count == 0) continue;

            var subjectTitle = MailCleaner.NormalizeSubject(ordered[0].Subject);
            var slug = WikiTextHelpers.Slugify(subjectTitle);
            var hash = WikiTextHelpers.ContentVersionHex($"{group.Key.series}:{group.Key.quarter}");
            var shortHash = hash[..6];
            var quarterLower = group.Key.quarter.ToLowerInvariant();
            var firstDate = ordered[0].StartUtc.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var stableId = $"meetings-series:{quarterLower}:{hash[..12]}";
            var relPath = $"meetings/{quarterLower}/meetings-{quarterLower}-{slug}-{shortHash}.md";
            var people = CollectParticipants(ordered);
            var md = FormatRecurringMarkdown(subjectTitle, group.Key.quarter, firstDate, rules.DataClass, ordered, people);

            results.Add(new PluginSourceRecord(
                Id: stableId,
                Title: $"{subjectTitle} ({group.Key.quarter})",
                Content: md,
                Date: firstDate,
                RelativePath: relPath,
                DataClass: rules.DataClass,
                Tags: new[] { "meetings", "series" },
                People: people));
        }

        // 2. One-off meetings with an agenda get their own dated file; short agenda-less ones share a monthly file.
        var shortByMonth = new SortedDictionary<string, List<CalendarMeetingItem>>(StringComparer.Ordinal);
        foreach (var item in oneOff.OrderBy(m => m.StartUtc).ThenBy(m => m.EntryId, StringComparer.Ordinal))
        {
            var cleanedBody = MailCleaner.CleanBody(item.BodyText);
            var month = item.StartUtc.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);
            if (cleanedBody.Length < 40)
            {
                if (!shortByMonth.TryGetValue(month, out var list))
                {
                    list = new List<CalendarMeetingItem>();
                    shortByMonth[month] = list;
                }
                list.Add(item);
                continue;
            }

            var dateStr = item.StartUtc.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var title = MailCleaner.NormalizeSubject(item.Subject);
            var slug = WikiTextHelpers.Slugify(title);
            var hash = WikiTextHelpers.ContentVersionHex($"{item.EntryId}:{dateStr}");
            var shortHash = hash[..6];
            var stableId = $"meetings:{dateStr}:{hash[..12]}";
            var relPath = $"meetings/{month}/meetings-{dateStr}-{slug}-{shortHash}.md";
            var people = CollectParticipants(new[] { item });
            var md = FormatSingleMeetingMarkdown(title, dateStr, rules.DataClass, item, cleanedBody, people);

            results.Add(new PluginSourceRecord(
                Id: stableId,
                Title: $"Meeting: {title}",
                Content: md,
                Date: dateStr,
                RelativePath: relPath,
                DataClass: rules.DataClass,
                Tags: new[] { "meetings" },
                People: people));
        }

        foreach (var (month, items) in shortByMonth)
        {
            var firstDate = $"{month}-01";
            var stableId = $"meetings-short:{month}";
            var relPath = $"meetings/{month}/meetings-{month}-short-meetings.md";
            var people = CollectParticipants(items);
            var md = FormatShortMeetingsMarkdown(month, firstDate, rules.DataClass, items, people);

            results.Add(new PluginSourceRecord(
                Id: stableId,
                Title: $"Meetings without agenda, {month}",
                Content: md,
                Date: firstDate,
                RelativePath: relPath,
                DataClass: rules.DataClass,
                Tags: new[] { "meetings", "digest" },
                People: people));
        }

        return results;
    }

    /// <summary>
    /// The short text triage judges a meeting file by: the file without its front matter, at most 3,000 characters.
    /// </summary>
    public static string TriageText(string markdown)
    {
        var body = markdown.Replace("\r\n", "\n");
        if (body.StartsWith("---\n", StringComparison.Ordinal))
        {
            var end = body.IndexOf("\n---\n", 4, StringComparison.Ordinal);
            if (end > 0) body = body[(end + 5)..];
        }
        body = body.Trim();
        return body.Length <= 3_000 ? body : body[..2_997].TrimEnd() + "...";
    }

    /// <summary>How many occurrences a meeting file lists (at least 1); triage judges a series again when it grows.</summary>
    public static int OccurrenceCount(string markdown) =>
        Math.Max(1, markdown.Split('\n').Count(l => l.StartsWith("- ", StringComparison.Ordinal) && l.Contains(" UTC (", StringComparison.Ordinal)));

    /// <summary>
    /// The privacy and size rules: private meetings are left out, and a meeting with many invitees is kept
    /// only when you organised or accepted it.
    /// </summary>
    public static bool IsKeptByRules(CalendarMeetingItem item, CalendarFilterRules rules)
    {
        if (rules.SkipPrivate && item.IsPrivate) return false;
        var attending = item.ResponseStatus is "organized" or "accepted";
        if (rules.MaxInviteesUnlessAttending > 0 && item.Attendees.Count > rules.MaxInviteesUnlessAttending && !attending)
        {
            return false;
        }
        return true;
    }

    /// <summary>
    /// Meeting files are rewritten whole, so they are built from every cached meeting of each group
    /// (series quarter, or month of short meetings) that received a fresh meeting. Groups whose
    /// newest month ended before <paramref name="closedBefore"/> are left as they are.
    /// </summary>
    public static IReadOnlyList<CalendarMeetingItem> SelectAffectedMeetings(
        IEnumerable<CalendarMeetingItem> allCached,
        IEnumerable<CalendarMeetingItem> fresh,
        DateTimeOffset closedBefore)
    {
        var closedMonth = closedBefore.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);
        var cachedList = allCached.ToList();
        // A closed month that was never imported is still written once.
        var writtenGroups = new HashSet<string>(cachedList.Select(GroupKey), StringComparer.Ordinal);
        var touched = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in fresh)
        {
            var key = GroupKey(m);
            if (string.CompareOrdinal(Month(m), closedMonth) < 0 && writtenGroups.Contains(key)) continue;
            touched.Add(key);
        }
        var byId = new Dictionary<string, CalendarMeetingItem>(StringComparer.Ordinal);
        foreach (var m in cachedList.Concat(fresh))
        {
            if (touched.Contains(GroupKey(m))) byId[m.EntryId] = m;
        }
        return byId.Values.ToList();
    }

    private static string Month(CalendarMeetingItem m) =>
        m.StartUtc.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);

    // One-off meetings with an agenda have their own file, so only their own entry matters.
    private static string GroupKey(CalendarMeetingItem m) => m.IsRecurring
        ? $"series|{(!string.IsNullOrWhiteSpace(m.SeriesKey) ? m.SeriesKey!.Trim() : MailCleaner.NormalizeSubject(m.Subject).ToLowerInvariant())}|{QuarterKey(m.StartUtc.UtcDateTime)}"
        : MailCleaner.CleanBody(m.BodyText).Length < 40
            ? $"short|{Month(m)}"
            : $"single|{m.EntryId}";

    private static string QuarterKey(DateTime dt)
    {
        var q = ((dt.Month - 1) / 3) + 1;
        return $"{dt.Year}-Q{q}";
    }

    private static List<string> CollectParticipants(IEnumerable<CalendarMeetingItem> items)
    {
        var set = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in items)
        {
            if (!string.IsNullOrWhiteSpace(m.OrganizerName)) set.Add(m.OrganizerName.Trim());
            foreach (var a in m.Attendees)
            {
                if (!string.IsNullOrWhiteSpace(a)) set.Add(a.Trim());
            }
        }
        return set.ToList();
    }

    private static string FormatRecurringMarkdown(
        string title,
        string quarter,
        string firstDate,
        string dataClass,
        IReadOnlyList<CalendarMeetingItem> occurrences,
        IReadOnlyList<string> people)
    {
        var first = occurrences[0];
        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: meetings");
        sb.AppendLine("connector: meetings");
        sb.AppendLine($"title: \"{EscapeYaml(title)} ({quarter})\"");
        sb.AppendLine($"date: {firstDate}");
        sb.AppendLine($"data_class: {dataClass}");
        if (people.Count > 0)
        {
            sb.AppendLine($"people: [{string.Join(", ", people.Select(p => $"\"{EscapeYaml(p)}\""))}]");
        }
        sb.AppendLine("tags: [meetings, recurring]");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.AppendLine($"# {title} ({quarter})");
        sb.AppendLine();
        sb.AppendLine($"- Organizer: {FormatPerson(first.OrganizerName, first.OrganizerEmail)}");
        sb.AppendLine($"- Response: {first.ResponseStatus}");
        if (first.Attendees.Count > 0)
        {
            sb.AppendLine($"- Invitees: {string.Join(", ", first.Attendees)}");
        }
        sb.AppendLine();
        sb.AppendLine("## Occurrences");
        sb.AppendLine();
        foreach (var occ in occurrences)
        {
            var d = occ.StartUtc.UtcDateTime.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
            var dur = Math.Max(0, (int)Math.Round((occ.EndUtc - occ.StartUtc).TotalMinutes));
            sb.AppendLine($"- {d} UTC ({dur} min, response: {occ.ResponseStatus})");
        }
        var sampleBody = MailCleaner.CleanBody(first.BodyText);
        if (!string.IsNullOrEmpty(sampleBody))
        {
            sb.AppendLine();
            sb.AppendLine("## Series description");
            sb.AppendLine();
            sb.AppendLine(sampleBody);
        }
        return sb.ToString().TrimEnd() + "\n";
    }

    private static string FormatSingleMeetingMarkdown(
        string title,
        string date,
        string dataClass,
        CalendarMeetingItem item,
        string cleanedBody,
        IReadOnlyList<string> people)
    {
        var dur = Math.Max(0, (int)Math.Round((item.EndUtc - item.StartUtc).TotalMinutes));
        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: meetings");
        sb.AppendLine("connector: meetings");
        sb.AppendLine($"title: \"Meeting: {EscapeYaml(title)}\"");
        sb.AppendLine($"date: {date}");
        sb.AppendLine($"data_class: {dataClass}");
        if (people.Count > 0)
        {
            sb.AppendLine($"people: [{string.Join(", ", people.Select(p => $"\"{EscapeYaml(p)}\""))}]");
        }
        sb.AppendLine("tags: [meetings]");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.AppendLine($"# {title}");
        sb.AppendLine();
        sb.AppendLine($"- Date: {item.StartUtc.UtcDateTime.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture)} UTC ({dur} min)");
        sb.AppendLine($"- Organizer: {FormatPerson(item.OrganizerName, item.OrganizerEmail)}");
        sb.AppendLine($"- Response: {item.ResponseStatus}");
        if (!string.IsNullOrWhiteSpace(item.Location))
        {
            sb.AppendLine($"- Location: {item.Location.Trim()}");
        }
        if (item.Attendees.Count > 0)
        {
            sb.AppendLine($"- Invitees: {string.Join(", ", item.Attendees)}");
        }
        sb.AppendLine();
        sb.AppendLine(cleanedBody);
        return sb.ToString().TrimEnd() + "\n";
    }

    private static string FormatShortMeetingsMarkdown(
        string month,
        string date,
        string dataClass,
        IReadOnlyList<CalendarMeetingItem> items,
        IReadOnlyList<string> people)
    {
        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: meetings");
        sb.AppendLine("connector: meetings");
        sb.AppendLine($"title: \"Meetings without agenda, {month}\"");
        sb.AppendLine($"date: {date}");
        sb.AppendLine($"data_class: {dataClass}");
        if (people.Count > 0)
        {
            sb.AppendLine($"people: [{string.Join(", ", people.Select(p => $"\"{EscapeYaml(p)}\""))}]");
        }
        sb.AppendLine("tags: [meetings, short]");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.AppendLine($"# Meetings without agenda ({month})");
        sb.AppendLine();
        foreach (var item in items)
        {
            var stamp = item.StartUtc.UtcDateTime.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
            var dur = Math.Max(0, (int)Math.Round((item.EndUtc - item.StartUtc).TotalMinutes));
            var invitees = item.Attendees.Count > 0 ? $"; invitees: {string.Join(", ", item.Attendees)}" : string.Empty;
            sb.AppendLine($"- **{stamp} UTC — {MailCleaner.NormalizeSubject(item.Subject)}** ({dur} min, organizer: {item.OrganizerName}, response: {item.ResponseStatus}{invitees})");
        }
        return sb.ToString().TrimEnd() + "\n";
    }

    private static string FormatPerson(string name, string email)
    {
        if (string.IsNullOrWhiteSpace(email)) return name;
        if (string.IsNullOrWhiteSpace(name)) return email;
        return $"{name} <{email}>";
    }

    private static bool MatchesAny(string value, IReadOnlyList<string> patterns)
    {
        if (string.IsNullOrWhiteSpace(value) || patterns.Count == 0) return false;
        foreach (var p in patterns)
        {
            var trimmed = p.Trim();
            if (!string.IsNullOrEmpty(trimmed) &&
                value.Contains(trimmed, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string EscapeYaml(string text)
    {
        return text.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }
}
