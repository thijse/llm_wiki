using System.Net;
using System.Text.RegularExpressions;

namespace LlmWiki.Mail;

public sealed record MailAttachmentItem(
    string Name,
    byte[]? Bytes = null,
    string? TextContent = null,
    string? MimeType = null,
    /// <summary>Readable text or image description from the host; null when the attachment was dropped.</summary>
    string? Summary = null);

public sealed record MailMessageItem(
    string EntryId,
    string? InternetMessageId,
    string? ConversationId,
    string Subject,
    string SenderName,
    string SenderEmail,
    IReadOnlyList<string> Recipients,
    DateTimeOffset ReceivedUtc,
    string FolderName,
    string BodyText,
    string? StoreId = null,
    bool IsMine = false,
    IReadOnlyDictionary<string, string>? Headers = null,
    IReadOnlyList<MailAttachmentItem>? Attachments = null);

public sealed record MailFilterRules(
    IReadOnlyList<string> SkipSenderPatterns,
    IReadOnlyList<string> DigestSubjectPatterns,
    string DataClass = "internal",
    int MaxBucketChars = 28_000,
    /// <summary>The user's rules from the mail rules file; null means none.</summary>
    IReadOnlyList<MailRule>? Rules = null);

public static partial class MailCleaner
{
    [GeneratedRegex(@"^(?:\s*(?:re|fw|fwd|aw|sv)\s*:\s*)+", RegexOptions.IgnoreCase)]
    private static partial Regex ReplyPrefixRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex HtmlTagRegex();

    [GeneratedRegex(@"\n{3,}")]
    private static partial Regex BlankLinesRegex();

    [GeneratedRegex(@"^\s*(?:fw|fwd)\s*:", RegexOptions.IgnoreCase)]
    private static partial Regex ForwardPrefixRegex();

    // Zero-width spaces and joiners, the byte-order mark and soft hyphens that mail clients leave in text.
    [GeneratedRegex("[\u200B-\u200D\u2060\uFEFF\u00AD]")]
    private static partial Regex InvisibleCharsRegex();

    // Warning banners that mail systems put at the top of messages from outside the organisation.
    // Only a bare "[EXTERNAL]" line, or a short line that names mail "from outside", counts as a banner.
    [GeneratedRegex(@"^\s*(?:\[external\]|(?:caution|external|warning)\b[^\n]{0,80}\b(?:originated|came|comes|is) from outside\b[^\n]{0,160})\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex ExternalBannerRegex();

    // The start of a legal disclaimer: a line that speaks of the message with legal words such as confidential,
    // privileged or "intended only for the recipient". It is cut only near the end of a message (see CleanBody).
    [GeneratedRegex(@"^\s*(?:disclaimer\s*:|(?:this|the information (?:contained )?in this) (?:e-?mail|message|communication)\b[^\n]{0,120}\b(?:confidential|privileged|unauthori[sz]ed|intended (?:only|solely|exclusively) for (?:the )?(?:use of the )?(?:named )?(?:recipient|addressee|individual)))", RegexOptions.IgnoreCase)]
    private static partial Regex DisclaimerStartRegex();

    /// <summary>A disclaimer is only cut when at most this many characters follow it, so real text is never lost.</summary>
    private const int MaxDisclaimerChars = 1_500;

    [GeneratedRegex(@"^\s*(?:sent from my|get outlook for)\b", RegexOptions.IgnoreCase)]
    private static partial Regex SentFromRegex();

    /// <summary>True when the subject starts with a forward prefix such as "Fw:" or "Fwd:".</summary>
    public static bool IsForward(string? subject) => ForwardPrefixRegex().IsMatch(subject ?? string.Empty);

    public static string NormalizeSubject(string? subject)
    {
        var raw = (subject ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(raw)) return "(No subject)";
        var stripped = ReplyPrefixRegex().Replace(raw, string.Empty).Trim();
        return string.IsNullOrEmpty(stripped) ? raw : stripped;
    }

    /// <summary>
    /// Turns a mail body into plain text worth keeping: removes HTML, invisible characters, outside-sender
    /// banners, "Sent from my phone" lines, legal disclaimers and quoted earlier messages. In a forwarded message
    /// (<paramref name="keepForwarded"/>) the forwarded text is the content, so it is kept. The result is cut
    /// to <paramref name="maxChars"/> characters.
    /// </summary>
    public static string CleanBody(string? body, bool keepForwarded = false, int maxChars = 20_000)
    {
        if (string.IsNullOrWhiteSpace(body)) return string.Empty;

        var normalized = InvisibleCharsRegex().Replace(body.Replace("\r\n", "\n").Replace('\r', '\n'), string.Empty);
        if (normalized.Contains("<html", StringComparison.OrdinalIgnoreCase) ||
            normalized.Contains("<div", StringComparison.OrdinalIgnoreCase))
        {
            normalized = WebUtility.HtmlDecode(HtmlTagRegex().Replace(normalized, " "));
        }

        var keptLines = new List<string>();
        var rawLines = normalized.Split('\n');
        // A forward keeps the first forwarded message; a second quoted message after it still ends the text.
        var forwardsLeft = keepForwarded ? 1 : 0;

        for (var i = 0; i < rawLines.Length; i++)
        {
            var line = rawLines[i].TrimEnd();
            var trimmed = line.Trim();

            // Stop at a quoted earlier message so it is not repeated, unless it is the text being forwarded.
            if (IsQuoteStart(rawLines, i))
            {
                if (forwardsLeft-- <= 0) break;
                // Keep the separator and its header block (From, Sent, To, Subject) up to the first blank line,
                // so the header lines are not taken for a second quote.
                var end = QuoteHeaderEnd(rawLines, i);
                for (var j = i; j <= end; j++) keptLines.Add(rawLines[j].TrimEnd());
                i = end;
                continue;
            }
            if (trimmed.StartsWith("On ", StringComparison.Ordinal) &&
                trimmed.EndsWith("wrote:", StringComparison.OrdinalIgnoreCase))
            {
                break;
            }
            // A disclaimer runs to the end of the message; it is cut only when little text follows it.
            if (DisclaimerStartRegex().IsMatch(trimmed) &&
                rawLines.Skip(i).Sum(l => l.Length + 1) <= MaxDisclaimerChars)
            {
                break;
            }
            if (trimmed.StartsWith('>') || ExternalBannerRegex().IsMatch(trimmed) || SentFromRegex().IsMatch(trimmed))
            {
                continue;
            }

            keptLines.Add(line);
        }

        var joined = BlankLinesRegex().Replace(string.Join('\n', keptLines).Trim(), "\n\n");
        return joined.Length <= maxChars ? joined : joined[..maxChars].TrimEnd() + "\n\n[Message shortened]";
    }

    /// <summary>True when line <paramref name="i"/> starts a quoted earlier message: a separator line, or a header block.</summary>
    private static bool IsQuoteStart(string[] lines, int i)
    {
        var trimmed = lines[i].Trim();
        if (trimmed.StartsWith("-----Original Message-----", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith("-----Original Appointment-----", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith("---------- Forwarded message", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith("________________________________", StringComparison.Ordinal))
        {
            return true;
        }
        // English and Dutch Outlook header blocks ("Van:" / "Verzonden:").
        var next = i + 1 < lines.Length ? lines[i + 1].TrimStart() : string.Empty;
        return (trimmed.StartsWith("From:", StringComparison.OrdinalIgnoreCase) &&
                (next.StartsWith("Sent:", StringComparison.OrdinalIgnoreCase) || next.StartsWith("Date:", StringComparison.OrdinalIgnoreCase))) ||
               (trimmed.StartsWith("Van:", StringComparison.OrdinalIgnoreCase) &&
                (next.StartsWith("Verzonden:", StringComparison.OrdinalIgnoreCase) || next.StartsWith("Datum:", StringComparison.OrdinalIgnoreCase)));
    }

    /// <summary>
    /// The last line of the quote header that starts at <paramref name="start"/>: the separator, then header lines
    /// such as "From:" and "Sent:", up to the first blank line or line that is not a header.
    /// </summary>
    private static int QuoteHeaderEnd(string[] lines, int start)
    {
        var end = start;
        for (var j = start + 1; j < lines.Length && j <= start + 8; j++)
        {
            var t = lines[j].Trim();
            if (t.Length == 0) break;
            if (!QuoteHeaderLineRegex().IsMatch(t)) break;
            end = j;
        }
        return end;
    }

    [GeneratedRegex(@"^(?:from|sent|date|to|cc|subject|reply-to)\s*:", RegexOptions.IgnoreCase)]
    private static partial Regex QuoteHeaderLineRegex();
}
