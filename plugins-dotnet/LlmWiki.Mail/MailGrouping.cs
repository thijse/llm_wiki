using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using LlmWiki.PluginSdk;

namespace LlmWiki.Mail;

public sealed record MailTriageFacts(
    IReadOnlyDictionary<string, string>? Headers,
    int RecipientCount,
    int MessageCount,
    int AttachmentCount,
    IReadOnlyList<string> AttachmentNames,
    /// <summary>Plain sentences about signs of mass mail, for the model.</summary>
    IReadOnlyList<string>? Signals = null,
    /// <summary>The sender of the first message not written by you, used to group related threads.</summary>
    string? Group = null);

/// <summary>The result of <see cref="MailGrouping.PlanRulesApply"/>.</summary>
public sealed record MailRulesApplyPlan(
    IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> Removed,
    IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> Rebuilt,
    IReadOnlyList<PluginSourceRecord> Digests,
    int MovedToDigest);

public static partial class MailGrouping
{
    [System.Text.RegularExpressions.GeneratedRegex(@"^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC")]
    private static partial System.Text.RegularExpressions.Regex MessageHeaderRegex();

    /// <summary>The headers that show a message was sent to a list or by a machine.</summary>
    private static readonly string[] MassHeaders = { "List-Unsubscribe", "List-Id", "Precedence", "Auto-Submitted" };

    /// <summary>Where a message goes: the user's rules first, then the skip-sender and digest-subject settings.</summary>
    public static MailRoute RouteOf(MailMessageItem msg, MailFilterRules rules)
    {
        if (MatchesAny(msg.SenderEmail, rules.SkipSenderPatterns) || MatchesAny(msg.SenderName, rules.SkipSenderPatterns))
        {
            return MailRoute.Skip;
        }
        var byRules = rules.Rules is null ? MailRoute.Thread : MailRules.Route(msg, rules.Rules);
        if (byRules != MailRoute.Thread) return byRules;
        return MatchesAny(msg.Subject, rules.DigestSubjectPatterns) ? MailRoute.Digest : MailRoute.Thread;
    }

    /// <summary>
    /// What applying the current rules to all saved messages changes: thread files that no longer have any message
    /// left (removed), thread files that lose some messages (rebuilt), and messages the rules now move to the
    /// weekly digest. Only thread records that already exist in the wiki (<paramref name="existingIds"/>) count.
    /// </summary>
    public static MailRulesApplyPlan PlanRulesApply(
        IReadOnlyList<MailMessageItem> cached,
        MailFilterRules rules,
        IReadOnlySet<string> existingIds)
    {
        var everything = new MailFilterRules(Array.Empty<string>(), Array.Empty<string>(), rules.DataClass, rules.MaxBucketChars);
        var before = BuildSourceRecordsWithMessages(cached, everything)
            .Where(b => b.Record.Id.StartsWith("mail:", StringComparison.Ordinal) && existingIds.Contains(b.Record.Id))
            .ToList();
        var after = BuildSourceRecordsWithMessages(cached, rules)
            .Where(b => b.Record.Id.StartsWith("mail:", StringComparison.Ordinal))
            .ToDictionary(b => b.Record.Id, StringComparer.Ordinal);

        var removed = new List<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)>();
        var rebuilt = new List<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)>();
        var movedToDigest = 0;
        foreach (var b in before)
        {
            var dropped = b.Messages.Where(m => RouteOf(m, rules) != MailRoute.Thread).ToList();
            if (dropped.Count == 0) continue;
            movedToDigest += dropped.Count(m => RouteOf(m, rules) == MailRoute.Digest);
            if (after.TryGetValue(b.Record.Id, out var remaining)) rebuilt.Add(remaining);
            else removed.Add(b);
        }
        // Weekly digests are rebuilt whole, so every week with a newly digested message is submitted again.
        var digestWeeks = before.SelectMany(b => b.Messages)
            .Where(m => RouteOf(m, rules) == MailRoute.Digest)
            .Select(m => IsoWeekKey(m.ReceivedUtc.UtcDateTime))
            .ToHashSet(StringComparer.Ordinal);
        var digests = BuildSourceRecordsWithMessages(cached.Where(m => RouteOf(m, rules) == MailRoute.Digest && digestWeeks.Contains(IsoWeekKey(m.ReceivedUtc.UtcDateTime))), rules)
            .Select(b => b.Record)
            .ToList();
        return new MailRulesApplyPlan(removed, rebuilt, digests, movedToDigest);
    }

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
            switch (RouteOf(msg, rules))
            {
                case MailRoute.Skip:
                    break;
                case MailRoute.Digest:
                    digestItems.Add(msg);
                    break;
                default:
                    threadItems.Add(msg);
                    break;
            }
        }

        var results = new List<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)>();

        // 1. Group conversation threads into monthly buckets (splits long threads cleanly by month).
        var byConvMonth = threadItems
            .GroupBy(m =>
            {
                // Outlook can assign one ConversationID to messages whose normalized subjects differ.
                // The source ID is based on the conversation and month, so the grouping must use that same identity.
                var normSubj = MailCleaner.NormalizeSubject(m.Subject);
                var convKey = !string.IsNullOrWhiteSpace(m.ConversationId)
                    ? m.ConversationId.Trim()
                    : normSubj.ToLowerInvariant();
                var month = m.ReceivedUtc.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);
                return (convKey, month);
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
            if (RouteOf(m, rules) == MailRoute.Digest)
                touchedWeeks.Add(IsoWeekKey(m.ReceivedUtc.UtcDateTime));
            else
                touchedThreads.Add(ThreadMonthKey(m));
        }

        var byId = new Dictionary<string, MailMessageItem>(StringComparer.Ordinal);
        foreach (var m in allCached.Concat(fresh))
        {
            var isDigest = RouteOf(m, rules) == MailRoute.Digest;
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
            var cleanedLen = MailCleaner.CleanBody(msg.BodyText, MailCleaner.IsForward(msg.Subject)).Length + 250;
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
        var entryIds = messages.Select(m => m.EntryId).Where(id => !string.IsNullOrWhiteSpace(id)).Distinct(StringComparer.Ordinal).ToList();
        var people = CollectParticipants(messages);

        var sb = new StringBuilder();
        sb.AppendLine("---");
        sb.AppendLine("type: mail");
        sb.AppendLine($"title: \"{EscapeYaml(title)}\"");
        sb.AppendLine($"date: {date}");
        sb.AppendLine($"data_class: {dataClass}");
        sb.AppendLine($"role: {MailRole(messages)}");
        sb.AppendLine($"message_ids: [{string.Join(", ", msgIds.Select(id => $"\"{EscapeYaml(id)}\""))}]");
        sb.AppendLine($"outlook_entry_ids: [{string.Join(", ", entryIds.Select(id => $"\"{EscapeYaml(id)}\""))}]");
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
            sb.AppendLine($"Outlook EntryID: `{m.EntryId}`");
            if (m.Recipients.Count > 0)
            {
                sb.AppendLine($"To: {string.Join(", ", m.Recipients)}");
            }
            sb.AppendLine();
            var cleaned = MailCleaner.CleanBody(m.BodyText, MailCleaner.IsForward(m.Subject));
            sb.AppendLine(string.IsNullOrEmpty(cleaned) ? "(Empty message body)" : cleaned);
            sb.AppendLine();
            foreach (var att in m.Attachments ?? Array.Empty<MailAttachmentItem>())
            {
                if (string.IsNullOrWhiteSpace(att.Summary)) continue;
                // The surrounding message carries its Outlook EntryID, so each extracted attachment can be traced back.
                sb.AppendLine($"### Attachment: {att.Name}");
                sb.AppendLine();
                sb.AppendLine(att.Summary.Trim());
                sb.AppendLine();
            }
        }

        return sb.ToString().TrimEnd() + "\n";
    }

    /// <summary>
    /// Puts a block (such as the triage "In short" summary) below the front matter and the first heading, so the
    /// file still starts with its front matter and the host does not add a second one.
    /// </summary>
    public static string InsertAfterHeading(string content, string? block)
    {
        if (string.IsNullOrWhiteSpace(block)) return content;
        var text = content.Replace("\r\n", "\n");
        var at = 0;
        if (text.StartsWith("---\n", StringComparison.Ordinal))
        {
            var end = text.IndexOf("\n---\n", 4, StringComparison.Ordinal);
            if (end >= 0) at = end + 5;
        }
        var heading = Regex.Match(text[at..], @"^[ \t]*\n*# [^\n]*\n");
        if (heading.Success) at += heading.Length;
        var before = at > 0 ? $"{text[..at]}\n" : string.Empty;
        return $"{before}{block.Trim()}\n\n{text[at..].TrimStart('\n')}";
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
        var signals = MassHeaders
            .Where(h => headers.TryGetValue(h, out var v) && !(h == "Auto-Submitted" && v.Trim().Equals("no", StringComparison.OrdinalIgnoreCase)))
            .Select(h => $"Has a {h} header ({Shorten(headers[h], 60)}), a sign of a mailing list or an automatic message")
            .ToList();
        var group = list.FirstOrDefault(m => !m.IsMine) is { } first
            ? (string.IsNullOrWhiteSpace(first.SenderEmail) ? first.SenderName : first.SenderEmail).Trim().ToLowerInvariant()
            : null;
        return new MailTriageFacts(
            headers.Count > 0 ? headers : null,
            list.Count == 0 ? 0 : list.Max(m => m.Recipients.Count),
            list.Count,
            list.Sum(m => m.Attachments?.Count ?? 0),
            list.SelectMany(m => m.Attachments ?? Array.Empty<MailAttachmentItem>()).Select(a => a.Name).Distinct().ToList(),
            signals.Count > 0 ? signals : null,
            string.IsNullOrEmpty(group) ? null : group);
    }

    /// <summary>
    /// A short view of a thread for the triage model: the subject, how many messages (and how many are yours),
    /// then one block per message as "Sender: cleaned text", each cut to 1,500 characters and all to 6,000.
    /// Attachment names are listed once at the end. Headers, signatures and quoted history are left out.
    /// </summary>
    public static string TriageText(IReadOnlyList<MailMessageItem> list)
    {
        if (list.Count == 0) return string.Empty;
        var sb = new StringBuilder();
        sb.AppendLine($"Thread: {MailCleaner.NormalizeSubject(list[0].Subject)}");
        sb.AppendLine($"Messages: {list.Count} ({list.Count(m => m.IsMine)} by me)");
        sb.AppendLine();
        const int total = 6_000;
        foreach (var m in list.OrderBy(m => m.ReceivedUtc))
        {
            var who = m.IsMine ? "Me" : string.IsNullOrWhiteSpace(m.SenderName) ? m.SenderEmail : m.SenderName;
            var body = MailCleaner.CleanBody(m.BodyText, MailCleaner.IsForward(m.Subject)).Replace('\n', ' ');
            var line = $"{who}: {Shorten(body, 1_500)}";
            if (sb.Length + line.Length > total)
            {
                sb.AppendLine(Shorten(line, Math.Max(0, total - sb.Length)));
                break;
            }
            sb.AppendLine(line);
        }
        var names = list.SelectMany(m => m.Attachments ?? Array.Empty<MailAttachmentItem>()).Select(a => a.Name).Distinct().ToList();
        if (names.Count > 0) sb.AppendLine($"Attachments: {string.Join(", ", names)}");
        // AppendLine writes "\r\n" on Windows; the text is the same on every system.
        return sb.ToString().Replace("\r\n", "\n").TrimEnd();
    }

    /// <summary>
    /// One line for the weekly digest when triage rates a thread low: who wrote last and the start of their
    /// message, for example "Kim Lee (3 messages): The release moves to May."
    /// </summary>
    public static string DigestLine(IReadOnlyList<MailMessageItem> list)
    {
        var last = list.OrderBy(m => m.ReceivedUtc).LastOrDefault();
        if (last is null) return string.Empty;
        var who = last.IsMine ? "Me" : string.IsNullOrWhiteSpace(last.SenderName) ? last.SenderEmail : last.SenderName;
        var count = list.Count > 1 ? $" ({list.Count} messages)" : string.Empty;
        var text = MailCleaner.CleanBody(last.BodyText, MailCleaner.IsForward(last.Subject)).Replace('\n', ' ');
        return $"{who}{count}: {Shorten(text, 200)}";
    }

    /// <summary>
    /// Removes the "### Attachment: name" sections of the given attachments from a rendered thread, used when
    /// triage judged them not worth keeping.
    /// </summary>
    public static string RemoveAttachmentSections(string markdown, IReadOnlyCollection<string> names)
    {
        if (names.Count == 0) return markdown;
        var lines = markdown.Replace("\r\n", "\n").Split('\n');
        var kept = new List<string>(lines.Length);
        var dropping = false;
        foreach (var line in lines)
        {
            // Document text can hold its own headings, so a dropped section ends only at the next attachment
            // or the next message header ("## yyyy-MM-dd HH:mm UTC").
            if (line.StartsWith("### Attachment: ", StringComparison.Ordinal))
            {
                dropping = names.Contains(line["### Attachment: ".Length..].Trim(), StringComparer.OrdinalIgnoreCase);
            }
            else if (MessageHeaderRegex().IsMatch(line))
            {
                dropping = false;
            }
            if (!dropping) kept.Add(line);
        }
        return string.Join('\n', kept);
    }

    /// <summary>Cuts a text to at most <paramref name="max"/> characters, ending in "..." when it was cut.</summary>
    private static string Shorten(string text, int max) =>
        text.Length <= max ? text : max <= 3 ? text[..max] : text[..(max - 3)].TrimEnd() + "...";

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
