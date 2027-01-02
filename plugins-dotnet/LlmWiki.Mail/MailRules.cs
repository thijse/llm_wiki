using System.Text.Json;
using System.Text.RegularExpressions;

namespace LlmWiki.Mail;

/// <summary>
/// The mail rules the user can edit in <c>.llm-wiki/mail-rules.json</c>. They are a configurable prefilter:
/// each rule matches a regular expression against one message before the connector asks an AI model. A rule can
/// leave the message out ("skip"), put it in the weekly digest ("digest"), or tell triage it matters ("keep").
/// </summary>
public sealed record MailRule(string Field, string Pattern, string Action, string? Note = null)
{
    /// <summary>The compiled pattern, or null when it is not a valid regular expression (it then never matches).</summary>
    private Regex? Regex { get; } = Compile(Pattern);

    /// <summary>Compiles a pattern once; a pattern the user typed wrongly gives null instead of stopping the sync.</summary>
    private static Regex? Compile(string pattern)
    {
        try
        {
            return new Regex(pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
        }
        catch (ArgumentException)
        {
            // Ignored on purpose: the rule is skipped.
            return null;
        }
    }

    /// <summary>True when the rule's field of the message matches its pattern.</summary>
    public bool Matches(MailMessageItem m)
    {
        var text = Field.ToLowerInvariant() switch
        {
            "sender" => $"{m.SenderName} <{m.SenderEmail}>",
            "subject" => m.Subject,
            "body" => m.BodyText,
            _ => null,
        };
        if (string.IsNullOrEmpty(text) || Regex is null) return false;
        try
        {
            return Regex.IsMatch(text);
        }
        catch (RegexMatchTimeoutException)
        {
            // A pattern too slow for this text is treated as no match.
            return false;
        }
    }
}

/// <summary>Where a message goes after the rules: left out, into the weekly digest, or into its thread file.</summary>
public enum MailRoute
{
    Skip,
    Digest,
    Thread,
}

public static class MailRules
{
    /// <summary>
    /// Rules used when the rules file does not exist yet: calendar replies, automatic replies, delivery
    /// reports and read receipts are left out.
    /// </summary>
    public static readonly IReadOnlyList<MailRule> Defaults = new[]
    {
        new MailRule("subject", @"^(accepted|declined|tentative|updated invitation|canceled|cancelled)\s*:", "skip", "Calendar replies"),
        new MailRule("subject", @"^(automatic reply|auto reply|autoreply|out of office)\b", "skip", "Automatic replies"),
        new MailRule("subject", @"^(undeliverable|delivery status notification|mail delivery failed|delivery has failed)", "skip", "Delivery reports"),
        new MailRule("subject", @"^read\s*:", "skip", "Read receipts"),
    };

    /// <summary>The comment header written at the top of a new rules file.</summary>
    public static readonly IReadOnlyList<string> FileHeader = new[]
    {
        "Mail rules (.llm-wiki/mail-rules.json)",
        "Each rule matches a regular expression (ignoring upper and lower case) against one message.",
        "  \"field\": \"sender\" (name and address), \"subject\" or \"body\".",
        "  \"action\": \"skip\" (leave the message out), \"digest\" (one line in the weekly mail digest) or",
        "            \"keep\" (tell the AI filter you want it kept).",
        "  \"note\": why the rule exists; a keep rule's note is shown to the AI filter.",
        "Example: { \"field\": \"subject\", \"pattern\": \"routine report\", \"action\": \"digest\", \"note\": \"Routine mail\" }.",
        "The first matching skip or digest rule wins. Comments and trailing commas are allowed.",
    };

    /// <summary>
    /// Reads the rules from the managed file's data (<c>{ "rules": [...] }</c>). Returns the defaults when the
    /// file holds no rules list, and leaves out entries without a field, pattern or known action.
    /// </summary>
    public static IReadOnlyList<MailRule> Parse(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object ||
            !data.TryGetProperty("rules", out var arr) ||
            arr.ValueKind != JsonValueKind.Array)
        {
            return Defaults;
        }
        var rules = new List<MailRule>();
        foreach (var r in arr.EnumerateArray())
        {
            if (r.ValueKind != JsonValueKind.Object) continue;
            string? Str(string name) => r.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            var field = Str("field");
            var pattern = Str("pattern");
            var action = Str("action")?.ToLowerInvariant();
            if (string.IsNullOrWhiteSpace(field) || string.IsNullOrWhiteSpace(pattern)) continue;
            if (action is not ("skip" or "digest" or "keep")) continue;
            rules.Add(new MailRule(field, pattern, action, Str("note")));
        }
        return rules;
    }

    /// <summary>The first skip or digest rule that matches decides the route; otherwise the message goes to its thread.</summary>
    public static MailRoute Route(MailMessageItem m, IReadOnlyList<MailRule> rules)
    {
        foreach (var rule in rules)
        {
            if (rule.Action == "keep" || !rule.Matches(m)) continue;
            return rule.Action == "skip" ? MailRoute.Skip : MailRoute.Digest;
        }
        return MailRoute.Thread;
    }

    /// <summary>The notes of the keep rules that match any of the messages, for the triage step.</summary>
    public static IReadOnlyList<string> KeepNotes(IEnumerable<MailMessageItem> messages, IReadOnlyList<MailRule> rules)
    {
        var notes = new List<string>();
        foreach (var rule in rules.Where(r => r.Action == "keep"))
        {
            if (messages.Any(rule.Matches))
            {
                notes.Add($"The user's mail rules say to keep this: {rule.Note ?? rule.Pattern}");
            }
        }
        return notes;
    }
}
