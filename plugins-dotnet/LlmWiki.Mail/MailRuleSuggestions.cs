using System.Text.Json;
using System.Text.RegularExpressions;
using LlmWiki.PluginSdk;

namespace LlmWiki.Mail;

/// <summary>
/// Builds conservative, reviewable mail-rule suggestions from repeated triage outcomes. It never changes the
/// active mail rules: callers store the returned suggestions separately for the user to inspect and copy.
/// </summary>
public sealed record MailRuleSuggestion(
    string Fingerprint,
    string Field,
    string Pattern,
    string Action,
    string Note,
    IReadOnlyList<string> ThreadIds,
    IReadOnlyList<MailRuleSuggestionEvidence> Evidence,
    IReadOnlyList<MailRuleOption>? Options = null);

/// <summary>One way to write the suggested rule; the user picks one in the Review page and may edit it.</summary>
public sealed record MailRuleOption(string Label, string Field, string Pattern, string Action);

/// <summary>Small redacted evidence record shown with a suggested mail rule.</summary>
public sealed record MailRuleSuggestionEvidence(string ThreadId, string Title, string? Date, string? Reason);

public static class MailRuleSuggestions
{
    private const int RequiredDistinctThreads = 3;
    private const int MaxEvidence = 5;

    /// <summary>
    /// Records a narrow observation for a low-value thread and returns a suggestion after three distinct threads
    /// support the same exact-sender or stable-subject-prefix rule. Existing active rules suppress suggestions.
    /// </summary>
    public static IReadOnlyList<MailRuleSuggestion> Update(
        JsonElement existing,
        IReadOnlyList<(PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages)> built,
        IReadOnlyDictionary<string, PluginTriageDecision> decisions,
        IReadOnlyList<MailRule> activeRules)
    {
        var prior = Parse(existing).ToDictionary(s => s.Fingerprint, StringComparer.Ordinal);
        var messagesById = new Dictionary<string, IReadOnlyList<MailMessageItem>>(StringComparer.Ordinal);
        foreach (var item in built)
        {
            if (!decisions.TryGetValue(item.Record.Id, out var decision)) continue;
            if (decision.Action is not ("low" or "skip")) continue;
            var candidate = CandidateFor(item, decision);
            if (candidate is null || MatchesExistingRule(candidate.Field, candidate.Pattern, candidate.Action, activeRules)) continue;

            if (!prior.TryGetValue(candidate.Fingerprint, out var current))
            {
                current = candidate;
            }
            prior[candidate.Fingerprint] = Merge(current, candidate);
            messagesById[item.Record.Id] = item.Messages;
        }
        return prior.Values
            .Where(s => s.ThreadIds.Count >= RequiredDistinctThreads)
            .Select(s => WithOptions(s, messagesById))
            .Where(s => !(s.Options ?? Array.Empty<MailRuleOption>()).Any(o => MatchesExistingRule(o.Field, o.Pattern, o.Action, activeRules)))
            .OrderBy(s => s.Field, StringComparer.Ordinal)
            .ThenBy(s => s.Pattern, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>Reads suggestion records from the managed JSON data, ignoring malformed entries.</summary>
    public static IReadOnlyList<MailRuleSuggestion> Parse(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("suggestions", out var list) || list.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<MailRuleSuggestion>();
        }
        var results = new List<MailRuleSuggestion>();
        foreach (var item in list.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) continue;
            string? Text(string key) => item.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            var fingerprint = Text("fingerprint");
            var field = Text("field");
            var pattern = Text("pattern");
            var action = Text("action");
            var note = Text("note");
            if (string.IsNullOrWhiteSpace(fingerprint) || field is not ("sender" or "subject") ||
                string.IsNullOrWhiteSpace(pattern) || action is not ("skip" or "digest") || string.IsNullOrWhiteSpace(note)) continue;
            var threadIds = item.TryGetProperty("threadIds", out var ids) && ids.ValueKind == JsonValueKind.Array
                ? ids.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()!).Distinct(StringComparer.Ordinal).ToList()
                : new List<string>();
            var evidence = new List<MailRuleSuggestionEvidence>();
            if (item.TryGetProperty("evidence", out var rawEvidence) && rawEvidence.ValueKind == JsonValueKind.Array)
            {
                foreach (var e in rawEvidence.EnumerateArray())
                {
                    if (e.ValueKind != JsonValueKind.Object) continue;
                    var id = e.TryGetProperty("threadId", out var idValue) && idValue.ValueKind == JsonValueKind.String ? idValue.GetString() : null;
                    var title = e.TryGetProperty("title", out var titleValue) && titleValue.ValueKind == JsonValueKind.String ? titleValue.GetString() : null;
                    if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(title)) continue;
                    var date = e.TryGetProperty("date", out var dateValue) && dateValue.ValueKind == JsonValueKind.String ? dateValue.GetString() : null;
                    var reason = e.TryGetProperty("reason", out var reasonValue) && reasonValue.ValueKind == JsonValueKind.String ? reasonValue.GetString() : null;
                    evidence.Add(new MailRuleSuggestionEvidence(id, title, date, reason));
                }
            }
            var options = new List<MailRuleOption>();
            if (item.TryGetProperty("options", out var rawOptions) && rawOptions.ValueKind == JsonValueKind.Array)
            {
                foreach (var o in rawOptions.EnumerateArray())
                {
                    if (o.ValueKind != JsonValueKind.Object) continue;
                    string? OptText(string key) => o.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
                    var (label, oField, oPattern, oAction) = (OptText("label"), OptText("field"), OptText("pattern"), OptText("action"));
                    if (string.IsNullOrWhiteSpace(label) || oField is not ("sender" or "subject" or "body") ||
                        string.IsNullOrWhiteSpace(oPattern) || oAction is not ("skip" or "digest")) continue;
                    options.Add(new MailRuleOption(label, oField, oPattern, oAction));
                }
            }
            results.Add(new MailRuleSuggestion(fingerprint, field, pattern, action, note, threadIds, evidence, options.Count > 0 ? options : null));
        }
        return results;
    }

    private static MailRuleSuggestion? CandidateFor(
        (PluginSourceRecord Record, IReadOnlyList<MailMessageItem> Messages) item,
        PluginTriageDecision decision)
    {
        var title = item.Record.Title;
        var evidence = new MailRuleSuggestionEvidence(item.Record.Id, title, item.Record.Date, decision.Verdict.Reason);
        var senders = item.Messages
            .Where(m => !m.IsMine && !string.IsNullOrWhiteSpace(m.SenderEmail))
            .Select(m => m.SenderEmail.Trim().ToLowerInvariant())
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (decision.Action == "skip" && decision.Verdict.MassMail == true && senders.Count == 1)
        {
            var sender = senders[0];
            // Sender rules test "Name <address>", so the address is matched between its angle brackets.
            var pattern = $"<{EscapeLiteral(sender)}>";
            return new MailRuleSuggestion(
                $"skip:sender:{sender}", "sender", pattern, "skip",
                "Suggested after repeated automated bulk-mail threads.", new[] { item.Record.Id }, new[] { evidence });
        }

        var category = decision.Verdict.Category?.Trim().ToLowerInvariant() ?? string.Empty;
        if (!LooksLikeRoutineAutomation(category)) return null;
        var prefix = SubjectPrefix(item.Messages.FirstOrDefault()?.Subject ?? title);
        if (prefix is null) return null;
        var subjectPattern = $"^{EscapeLiteral(prefix)}(?:\\s*[:\\-]|$)";
        return new MailRuleSuggestion(
            $"digest:subject:{prefix.ToLowerInvariant()}", "subject", subjectPattern, "digest",
            "Suggested after repeated low-value automated threads.", new[] { item.Record.Id }, new[] { evidence });
    }

    /// <summary>
    /// Adds other ways to write the rule, from narrow to broad: the sender together with the subject start all
    /// examples share, that subject start alone, a sentence all bodies share, and the whole sender. Options from
    /// an earlier run are kept when this run has no messages for the suggestion.
    /// </summary>
    private static MailRuleSuggestion WithOptions(
        MailRuleSuggestion s,
        IReadOnlyDictionary<string, IReadOnlyList<MailMessageItem>> messagesById)
    {
        var messages = s.ThreadIds.Where(messagesById.ContainsKey).SelectMany(id => messagesById[id]).Where(m => !m.IsMine).ToList();
        var subjects = s.Evidence.Select(e => e.Title)
            .Concat(messages.Select(m => MailCleaner.NormalizeSubject(m.Subject)))
            .Distinct(StringComparer.Ordinal).ToList();
        var options = new List<MailRuleOption>();
        var senders = messages.Select(m => m.SenderEmail.Trim().ToLowerInvariant()).Where(e => e.Length > 0).Distinct(StringComparer.Ordinal).ToList();
        var sender = senders.Count == 1 ? senders[0] : s.Field == "sender" ? SenderFromPattern(s.Pattern) : null;
        var prefix = CommonPrefix(subjects);
        if (prefix is not null)
        {
            options.Add(new MailRuleOption($"Subject starts with \"{prefix}\"", "subject", $"^{EscapeLiteral(prefix)}", s.Action));
        }
        var phrase = CommonBodyLine(messages);
        if (phrase is not null)
        {
            options.Add(new MailRuleOption($"Text contains \"{phrase}\"", "body", EscapeLiteral(phrase), s.Action));
        }
        if (sender is not null)
        {
            options.Add(new MailRuleOption($"All mail from {sender}", "sender", $"<{EscapeLiteral(sender)}>", s.Action));
        }
        if (messages.Count == 0 && s.Options is { Count: > 0 }) return s;
        if (options.Count == 0)
        {
            options.Add(new MailRuleOption(s.Field == "sender" ? "Sender" : "Subject", s.Field, s.Pattern, s.Action));
        }
        // The narrowest option becomes the default, so accepting without choosing never blocks a whole sender.
        var first = options[0];
        return s with { Field = first.Field, Pattern = first.Pattern, Action = first.Action, Options = options };
    }

    /// <summary>Escapes text for a regular expression but leaves spaces and '#' plain, so the user can read and edit it.</summary>
    public static string EscapeLiteral(string text) =>
        Regex.Escape(text).Replace("\\ ", " ", StringComparison.Ordinal).Replace("\\#", "#", StringComparison.Ordinal);

    /// <summary>The address in a suggested exact-sender pattern such as <c>^a@b\.com$</c>.</summary>
    private static string? SenderFromPattern(string pattern)
    {
        var inner = pattern.Trim('^', '$', '<', '>');
        var unescaped = Regex.Unescape(inner);
        return unescaped.Contains('@') ? unescaped : null;
    }

    /// <summary>
    /// The longest start that all subjects share, cut back to a word end and at least 8 characters long, or null.
    /// For "[Build succeeded] App - 1a2b" and "[Build succeeded] App - 3c4d" this is "[Build succeeded] App -".
    /// </summary>
    public static string? CommonPrefix(IReadOnlyList<string> subjects)
    {
        if (subjects.Count == 0) return null;
        var prefix = subjects[0];
        foreach (var s in subjects.Skip(1))
        {
            var n = 0;
            while (n < prefix.Length && n < s.Length && char.ToLowerInvariant(prefix[n]) == char.ToLowerInvariant(s[n])) n++;
            prefix = prefix[..n];
        }
        // Stop at a word boundary so a shared first letter of a changing number is not kept.
        if (prefix.Length < subjects.Min(s => s.Length))
        {
            var cut = prefix.LastIndexOfAny(new[] { ' ', ']', ':', '-', '|', ')' });
            prefix = cut >= 0 ? prefix[..(cut + 1)] : string.Empty;
        }
        prefix = prefix.TrimEnd();
        return prefix.Length >= 8 ? prefix : null;
    }

    /// <summary>A line of 12 to 80 characters that appears in every body, preferring the first one; null when none.</summary>
    private static string? CommonBodyLine(IReadOnlyList<MailMessageItem> messages)
    {
        if (messages.Count < 2) return null;
        static IEnumerable<string> Lines(MailMessageItem m) => MailCleaner.CleanBody(m.BodyText)
            .Split('\n').Select(l => l.Trim()).Where(l => l.Length is >= 12 and <= 80 && !l.Any(char.IsDigit));
        var shared = new HashSet<string>(Lines(messages[0]), StringComparer.Ordinal);
        foreach (var m in messages.Skip(1)) shared.IntersectWith(Lines(m));
        return Lines(messages[0]).FirstOrDefault(shared.Contains);
    }

    private static MailRuleSuggestion Merge(MailRuleSuggestion prior, MailRuleSuggestion observation)
    {
        var ids = prior.ThreadIds.Concat(observation.ThreadIds).Distinct(StringComparer.Ordinal).Take(MaxEvidence).ToList();
        var evidence = prior.Evidence.Concat(observation.Evidence)
            .GroupBy(e => e.ThreadId, StringComparer.Ordinal).Select(g => g.First()).Take(MaxEvidence).ToList();
        return prior with { ThreadIds = ids, Evidence = evidence };
    }

    private static bool MatchesExistingRule(string field, string pattern, string action, IReadOnlyList<MailRule> rules) =>
        rules.Any(rule => rule.Field.Equals(field, StringComparison.OrdinalIgnoreCase) &&
                          rule.Pattern.Equals(pattern, StringComparison.OrdinalIgnoreCase) &&
                          rule.Action.Equals(action, StringComparison.OrdinalIgnoreCase));

    private static bool LooksLikeRoutineAutomation(string category) =>
        category.Contains("build", StringComparison.Ordinal) || category.Contains("time", StringComparison.Ordinal) ||
        category.Contains("notification", StringComparison.Ordinal) || category.Contains("alert", StringComparison.Ordinal) ||
        category.Contains("status", StringComparison.Ordinal);

    private static string? SubjectPrefix(string subject)
    {
        var normalized = MailCleaner.NormalizeSubject(subject).Trim();
        var split = normalized.IndexOfAny(new[] { ':', '-' });
        var prefix = (split > 0 ? normalized[..split] : normalized).Trim();
        return prefix.Length is >= 4 and <= 80 ? prefix : null;
    }
}
