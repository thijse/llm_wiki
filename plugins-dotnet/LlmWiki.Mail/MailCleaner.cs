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
    int MaxBucketChars = 28_000);

public static partial class MailCleaner
{
    [GeneratedRegex(@"^(?:\s*(?:re|fw|fwd|aw|sv)\s*:\s*)+", RegexOptions.IgnoreCase)]
    private static partial Regex ReplyPrefixRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex HtmlTagRegex();

    [GeneratedRegex(@"\n{3,}")]
    private static partial Regex BlankLinesRegex();

    public static string NormalizeSubject(string? subject)
    {
        var raw = (subject ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(raw)) return "(No subject)";
        var stripped = ReplyPrefixRegex().Replace(raw, string.Empty).Trim();
        return string.IsNullOrEmpty(stripped) ? raw : stripped;
    }

    public static string CleanBody(string? body)
    {
        if (string.IsNullOrWhiteSpace(body)) return string.Empty;

        var normalized = body.Replace("\r\n", "\n").Replace('\r', '\n');
        if (normalized.Contains("<html", StringComparison.OrdinalIgnoreCase) ||
            normalized.Contains("<div", StringComparison.OrdinalIgnoreCase))
        {
            normalized = WebUtility.HtmlDecode(HtmlTagRegex().Replace(normalized, " "));
        }

        var keptLines = new List<string>();
        var rawLines = normalized.Split('\n');

        for (var i = 0; i < rawLines.Length; i++)
        {
            var line = rawLines[i].TrimEnd();
            var trimmed = line.Trim();

            // Stop at standard quoted-reply separators so earlier messages in a thread are not repeated.
            if (trimmed.StartsWith("-----Original Message-----", StringComparison.OrdinalIgnoreCase) ||
                trimmed.StartsWith("________________________________", StringComparison.Ordinal))
            {
                break;
            }
            if (trimmed.StartsWith("From:", StringComparison.OrdinalIgnoreCase) &&
                i + 1 < rawLines.Length &&
                (rawLines[i + 1].TrimStart().StartsWith("Sent:", StringComparison.OrdinalIgnoreCase) ||
                 rawLines[i + 1].TrimStart().StartsWith("Date:", StringComparison.OrdinalIgnoreCase)))
            {
                break;
            }
            if (trimmed.StartsWith("On ", StringComparison.Ordinal) &&
                trimmed.EndsWith("wrote:", StringComparison.OrdinalIgnoreCase))
            {
                break;
            }
            if (trimmed.StartsWith('>'))
            {
                continue;
            }

            keptLines.Add(line);
        }

        var joined = string.Join('\n', keptLines).Trim();
        return BlankLinesRegex().Replace(joined, "\n\n");
    }
}
