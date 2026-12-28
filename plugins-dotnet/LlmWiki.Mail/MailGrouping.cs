using System.Globalization;
using System.Text;
using LlmWiki.PluginSdk;

namespace LlmWiki.Mail;

public sealed record MailTriageFacts(
    IReadOnlyDictionary<string, string>? Headers,
    int RecipientCount,
    int MessageCount,
    int AttachmentCount,
    IReadOnlyList<string> AttachmentNames);

public static class MailGrouping
{
    public const string DefaultTriagePrompt =
        "Review the email subject, sender, and excerpt for project {{project}}. " +
        "Decide whether it contains durable project knowledge ('thread'), low-priority background ('digest'), or noise ('skip').";

    public static IReadOnlyList<PluginSourceRecord> BuildSourceRecords(
        IEnumerable<MailMessageItem> messages,
        MailFilterRules rules) =>
        BuildSourceRecordsWithMessages(messages, rules).Select(r => r.Record).ToList();

    /// <summary>Like <see cref="BuildSourceRecords"/>, with the messages each record was built from.</summary>
    public static IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> BuildSourceRecordsWithMessages(
        IEnumerable<MailMessageItem> messages,
        MailFilterRules rules)
    {
        var digestItems = new List<MailMessageItem>();
        var threadItems = new List<MailMessageItem>();

        foreach (var msg in messages)
        {
            if (MatchesAny(msg.SenderEmail, rules.SkipSenderPatterns) ||
                MatchesAny(msg.SenderName, rules.SkipSenderPatterns))
            {
                continue;
            }

            if (MatchesAny(msg.Subject, rules.DigestSubjectPatterns))
            {
                digestItems.Add(msg);
            }
            else
            {
                threadItems.Add(msg);
            }
        }

        var results = new List<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)>();

        // 1. Group conversation threads into monthly buckets (splits long threads cleanly by month).
        var byConvMonth = threadItems
            .GroupBy(m =>
            {
                var normSubj = MailCleaner.NormalizeSubject(m.Subject);
                var convKey = !string.IsNullOrWhiteSpace(m.ConversationId)
                    ? m.ConversationId.Trim()
                    : normSubj.ToLowerInvariant();
                var month = m.ReceivedUtc.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);
                return (convKey, normSubj, month);
            })
            .OrderBy(g => g.Key.month, StringComparer.Ordinal)
            .ThenBy(g => g.Key.convKey, StringComparer.Ordinal);

        foreach (var group in byConvMonth)
        {
            var ordered = group
                .OrderBy(m => m.ReceivedUtc)
                .ThenBy(m => m.EntryId, StringComparer.Ordinal)
                .ToList();
            if (ordered.Count == 0) continue;

            var firstDate = ordered[0].ReceivedUtc.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var subjectTitle = MailCleaner.NormalizeSubject(ordered[0].Subject);
            var slug = WikiTextHelpers.Slugify(subjectTitle);
            var convHash = WikiTextHelpers.ContentVersionHex($"{group.Key.convKey}:{group.Key.month}");
            var shortHash = convHash[..6];

            var chunks = SplitIntoBoundedParts(ordered, rules.MaxBucketChars);
            for (var partIdx = 0; partIdx < chunks.Count; partIdx++)
            {
                var chunk = chunks[partIdx];
                var suffix = chunks.Count > 1 ? $"-p{partIdx + 1}" : string.Empty;
                var stableId = $"mail:{group.Key.month}:{convHash[..12]}{suffix}";
                var relPath = $"mail/{group.Key.month}/mail-{firstDate}-{slug}-{shortHash}{suffix}.md";
                var title = chunks.Count > 1 ? $"{subjectTitle} (Part {partIdx + 1})" : subjectTitle;
                var markdown = FormatThreadMarkdown(title, firstDate, rules.DataClass, chunk);

                var people = CollectParticipants(chunk);
                results.Add((new PluginSourceRecord(
                    Id: stableId,
                    Title: title,
                    Content: markdown,
                    Date: firstDate,
                    RelativePath: relPath,
                    DataClass: rules.DataClass,
                    Tags: new[] { "mail" },
                    People: people), chunk));
            }
        }

        // 2. Group low-value items into fixed weekly digests so each message does not become its own page.
        var byWeek = digestItems
            .GroupBy(m => IsoWeekKey(m.ReceivedUtc.UtcDateTime))
            .OrderBy(g => g.Key, StringComparer.Ordinal);

        foreach (var weekGroup in byWeek)
        {
            var ordered = weekGroup
                .OrderBy(m => m.ReceivedUtc)
                .ThenBy(m => m.EntryId, StringComparer.Ordinal)
                .ToList();
            if (ordered.Count == 0) continue;

            var weekKey = weekGroup.Key; // e.g. "2026-W45"
            var lastDate = ordered[^1].ReceivedUtc.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var title = $"Mail Digest {weekKey}";
            var stableId = $"mail-digest:{weekKey.ToLowerInvariant()}";
            var relPath = $"mail/digests/mail-digest-{weekKey.ToLowerInvariant()}.md";
            var markdown = FormatDigestMarkdown(title, lastDate, rules.DataClass, ordered);

            results.Add((new PluginSourceRecord(
                Id: stableId,
                Title: title,
                Content: markdown,
                Date: lastDate,
                RelativePath: relPath,
                DataClass: rules.DataClass,
                Tags: new[] { "mail", "digest" }), ordered));
        }

        return results;
    }

    /// <summary>
    /// Thread files are rewritten whole, so they must be built from every cached message of each
    /// thread-month (and digest week) that received fresh mail, not only from the fresh messages.
    /// </summary>
    public static IReadOnlyList<MailMessageItem> SelectAffectedMessages(
        IEnumerable<MailMessageItem> allCached,
        IEnumerable<MailMessageItem> fresh,
        MailFilterRules rules)
    {
        var touchedThreads = new HashSet<string>(StringComparer.Ordinal);
        var touchedWeeks = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in fresh)
        {
            if (MatchesAny(m.Subject, rules.DigestSubjectPatterns))
                touchedWeeks.Add(IsoWeekKey(m.ReceivedUtc.UtcDateTime));
            else
                touchedThreads.Add(ThreadMonthKey(m));
        }

        var byId = new Dictionary<string, MailMessageItem>(StringComparer.Ordinal);
        foreach (var m in allCached.Concat(fresh))
        {
            var isDigest = MatchesAny(m.Subject, rules.DigestSubjectPatterns);
            var hit = isDigest
                ? touchedWeeks.Contains(IsoWeekKey(m.ReceivedUtc.UtcDateTime))
                : touchedThreads.Contains(ThreadMonthKey(m));
            if (hit) byId[MessageKey(m)] = m;
        }
        return byId.Values.ToList();
    }

    public static string MessageKey(MailMessageItem m) =>
        !string.IsNullOrWhiteSpace(m.InternetMessageId) ? m.InternetMessageId! : m.EntryId;

    private static string ThreadMonthKey(MailMessageItem m)
    {
        var convKey = !string.IsNullOrWhiteSpace(m.ConversationId)
            ? m.ConversationId.Trim()
            : MailCleaner.NormalizeSubject(m.Subject).ToLowerInvariant();
        return $"{convKey}|{m.ReceivedUtc.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture)}";
    }

    private static List<List<MailMessageItem>> SplitIntoBoundedParts(
        IReadOnlyList<MailMessageItem> ordered,
        int maxChars)
    {
        var parts = new List<List<MailMessageItem>>();
        var current = new List<MailMessageItem>();
        var currentLen = 0;

        foreach (var msg in ordered)
        {
            var cleanedLen = MailCleaner.CleanBody(msg.BodyText).Length + 250;
            if (current.Count > 0 && currentLen + cleanedLen > maxChars)
            {
                parts.Add(current);
                current = new List<MailMessageItem>();
                currentLen = 0;
            }
            current.Add(msg);
            currentLen += cleanedLen;
        }
        if (current.Count > 0) parts.Add(current);
        return parts;
    }

    private static List<string> CollectParticipants(IEnumerable<MailMessageItem> items)
    {
        var set = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in items)
        {
            if (!string.IsNullOrWhiteSpace(m.SenderName)) set.Add(m.SenderName.Trim());
            foreach (var r in m.Recipients)
            {
                if (!string.IsNullOrWhiteSpace(r)) set.Add(r.Trim());
            }
        }
        return set.ToList();
    }

    private static string FormatThreadMarkdown(
        string title,
        string date,
        string dataClass,
        IReadOnlyList<MailMessageItem> messages)
    {
        var msgIds = messages
            .Select(m => !string.IsNullOrWhiteSpace(m.InternetMessageId) ? m.InternetMessageId! : m.EntryId)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var people = CollectParticipants(messages);

        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: mail");
        sb.AppendLine($"title: \"{EscapeYaml(title)}\"");
        sb.AppendLine($"date: {date}");
        sb.AppendLine($"data_class: {dataClass}");
        sb.AppendLine($"role: {MailRole(messages)}");
        sb.AppendLine($"message_ids: [{string.Join(", ", msgIds.Select(id => $"\"{EscapeYaml(id)}\""))}]");
        if (people.Count > 0)
        {
            sb.AppendLine($"people: [{string.Join(", ", people.Select(p => $"\"{EscapeYaml(p)}\""))}]");
        }
        sb.AppendLine("tags: [mail]");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.AppendLine($"# {title}");
        sb.AppendLine();

        foreach (var m in messages)
        {
            var stamp = m.ReceivedUtc.UtcDateTime.ToString("yyyy-MM-dd HH:mm 'UTC'", CultureInfo.InvariantCulture);
            var sender = string.IsNullOrWhiteSpace(m.SenderEmail)
                ? m.SenderName
                : $"{m.SenderName} <{m.SenderEmail}>";
            sb.AppendLine($"## {stamp} — {sender}{(m.IsMine ? " (me)" : string.Empty)}");
            if (m.Recipients.Count > 0)
            {
                sb.AppendLine($"To: {string.Join(", ", m.Recipients)}");
            }
            sb.AppendLine();
            var cleaned = MailCleaner.CleanBody(m.BodyText);
            sb.AppendLine(string.IsNullOrEmpty(cleaned) ? "(Empty message body)" : cleaned);
            sb.AppendLine();
            foreach (var att in m.Attachments ?? Array.Empty<MailAttachmentItem>())
            {
                if (string.IsNullOrWhiteSpace(att.Summary)) continue;
                sb.AppendLine($"### Attachment: {att.Name}");
                sb.AppendLine();
                sb.AppendLine(att.Summary.Trim());
                sb.AppendLine();
            }
        }

        return sb.ToString().TrimEnd() + "\n";
    }

    /// <summary>"output" when only you wrote, "input" when only others did, otherwise "both".</summary>
    public static string MailRole(IReadOnlyList<MailMessageItem> messages)
    {
        var mine = messages.Count(m => m.IsMine);
        if (mine == 0) return "input";
        return mine == messages.Count ? "output" : "both";
    }

    /// <summary>Facts triage needs per thread file: bulk-mail headers, widest recipient list, counts.</summary>
    public static MailTriageFacts TriageFacts(IReadOnlyList<MailMessageItem> list)
    {
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in list)
        {
            foreach (var (k, v) in m.Headers ?? new Dictionary<string, string>()) headers[k] = v;
        }
        // Your own messages are never bulk mail, so a thread you wrote in is not dropped by headers.
        if (list.Any(m => m.IsMine)) headers.Clear();
        return new MailTriageFacts(
            headers.Count > 0 ? headers : null,
            list.Count == 0 ? 0 : list.Max(m => m.Recipients.Count),
            list.Count,
            list.Sum(m => m.Attachments?.Count ?? 0),
            list.SelectMany(m => m.Attachments ?? Array.Empty<MailAttachmentItem>()).Select(a => a.Name).Distinct().ToList());
    }

    private static string FormatDigestMarkdown(
        string title,
        string date,
        string dataClass,
        IReadOnlyList<MailMessageItem> items)
    {
        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: mail-digest");
        sb.AppendLine($"title: \"{EscapeYaml(title)}\"");
        sb.AppendLine($"date: {date}");
        sb.AppendLine($"data_class: {dataClass}");
        sb.AppendLine("tags: [mail, digest]");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.AppendLine($"# {title}");
        sb.AppendLine();

        foreach (var m in items)
        {
            var day = m.ReceivedUtc.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var clean = MailCleaner.CleanBody(m.BodyText).Replace('\n', ' ');
            if (clean.Length > 240) clean = clean[..240].TrimEnd() + "...";
            sb.AppendLine($"- **{day}** — **{m.Subject}** ({m.SenderName}): {clean}");
        }

        return sb.ToString().TrimEnd() + "\n";
    }

    private static string IsoWeekKey(DateTime utc)
    {
        var year = ISOWeek.GetYear(utc);
        var week = ISOWeek.GetWeekOfYear(utc);
        return $"{year:D4}-W{week:D2}";
    }

    private static bool MatchesAny(string? text, IReadOnlyList<string> patterns)
    {
        if (string.IsNullOrWhiteSpace(text) || patterns.Count == 0) return false;
        foreach (var p in patterns)
        {
            var trimmed = p.Trim();
            if (!string.IsNullOrEmpty(trimmed) &&
                text.Contains(trimmed, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string EscapeYaml(string value) =>
        value.Replace("\\", "\\\\").Replace("\"", "\\\"");
}
