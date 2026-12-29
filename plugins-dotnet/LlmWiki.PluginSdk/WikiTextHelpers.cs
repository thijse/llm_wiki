using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace LlmWiki.PluginSdk;

/// <summary>
/// Pure text, slug, hash, and owned-section helpers matching the TypeScript SDK and Rust write gate.
/// Verified against src/plugin-sdk/shared-sdk-cases.json.
/// </summary>
public static partial class WikiTextHelpers
{
    [GeneratedRegex(@"[^a-z0-9]+")]
    private static partial Regex NonAlphanumericRegex();

    public static string Slugify(string value)
    {
        var lowered = (value ?? string.Empty).ToLowerInvariant();
        var dashed = NonAlphanumericRegex().Replace(lowered, "-").Trim('-');
        if (dashed.Length > 48)
        {
            dashed = dashed[..48].TrimEnd('-');
        }
        return string.IsNullOrEmpty(dashed) ? "item" : dashed;
    }

    public static string ContentVersionHex(string content)
    {
        var bytes = Encoding.UTF8.GetBytes(content ?? string.Empty);
        var digest = SHA256.HashData(bytes);
        var sb = new StringBuilder(32);
        for (var i = 0; i < 16; i++)
        {
            sb.Append(digest[i].ToString("x2"));
        }
        return sb.ToString();
    }

    public static string UpsertOwnedSection(
        string? existingContent,
        string pluginId,
        string sectionName,
        string sectionBody,
        string? newPageFrontmatterAndHeading = null)
    {
        var startMarker = $"<!-- {pluginId}:{sectionName}:start -->";
        var endMarker = $"<!-- {pluginId}:{sectionName}:end -->";
        var block = $"{startMarker}\n{(sectionBody ?? string.Empty).Trim()}\n{endMarker}";

        if (string.IsNullOrEmpty(existingContent))
        {
            var header = (newPageFrontmatterAndHeading ?? string.Empty).Trim();
            return string.IsNullOrEmpty(header) ? $"{block}\n" : $"{header}\n\n{block}\n";
        }

        var startIdx = existingContent.IndexOf(startMarker, StringComparison.Ordinal);
        var endIdx = existingContent.IndexOf(endMarker, StringComparison.Ordinal);
        if (startIdx != -1 && endIdx > startIdx)
        {
            return string.Concat(
                existingContent.AsSpan(0, startIdx),
                block,
                existingContent.AsSpan(endIdx + endMarker.Length));
        }

        var trimmed = existingContent.TrimEnd();
        return string.IsNullOrEmpty(trimmed) ? $"{block}\n" : $"{trimmed}\n\n{block}\n";
    }

    [GeneratedRegex(@"^#\s+[^\n]+", RegexOptions.Multiline)]
    private static partial Regex FirstH1Regex();

    public static string UpsertHeaderOwnedSection(
        string? existingContent,
        string pluginId,
        string sectionName,
        string sectionBody,
        string? newPageFrontmatterAndHeading = null)
    {
        var startMarker = $"<!-- {pluginId}:{sectionName}:start -->";
        var endMarker = $"<!-- {pluginId}:{sectionName}:end -->";
        var block = $"{startMarker}\n{(sectionBody ?? string.Empty).Trim()}\n{endMarker}";

        if (string.IsNullOrEmpty(existingContent))
        {
            var header = (newPageFrontmatterAndHeading ?? string.Empty).Trim();
            return string.IsNullOrEmpty(header) ? $"{block}\n" : $"{header}\n\n{block}\n";
        }

        var normalized = existingContent.Replace("\r\n", "\n");
        var startIdx = normalized.IndexOf(startMarker, StringComparison.Ordinal);
        var endIdx = normalized.IndexOf(endMarker, StringComparison.Ordinal);
        if (startIdx != -1 && endIdx > startIdx)
        {
            normalized = string.Concat(
                normalized.AsSpan(0, startIdx),
                normalized.AsSpan(endIdx + endMarker.Length));
            while (normalized.Contains("\n\n\n", StringComparison.Ordinal))
            {
                normalized = normalized.Replace("\n\n\n", "\n\n", StringComparison.Ordinal);
            }
            normalized = normalized.TrimEnd() + "\n";
        }

        var fmEnd = 0;
        if (normalized.StartsWith("---\n", StringComparison.Ordinal))
        {
            var closeIdx = normalized.IndexOf("\n---\n", 4, StringComparison.Ordinal);
            if (closeIdx != -1) fmEnd = closeIdx + 5;
        }

        var afterFm = normalized[fmEnd..];
        var h1Match = FirstH1Regex().Match(afterFm);
        var splitAt = h1Match.Success ? fmEnd + h1Match.Index + h1Match.Length : fmEnd;

        var prefix = normalized[..splitAt].TrimEnd('\n');
        var suffix = normalized[splitAt..].TrimStart('\n');
        if (string.IsNullOrEmpty(prefix))
        {
            return string.IsNullOrEmpty(suffix) ? $"{block}\n" : $"{block}\n\n{suffix}";
        }
        return string.IsNullOrEmpty(suffix) ? $"{prefix}\n\n{block}\n" : $"{prefix}\n\n{block}\n\n{suffix}";
    }

    [GeneratedRegex(@"<!--\s*([^>]+?)\s*-->")]
    private static partial Regex HtmlCommentRegex();

    [GeneratedRegex(@"^(?:llm-wiki:(?:embedded-images|no-agents|recent-start|recent-end)|[^:\s]+:[^:\s]+:(?:start|end))$", RegexOptions.IgnoreCase)]
    private static partial Regex OwnedMarkerInnerRegex();

    /// <summary>
    /// Removes owned-section and lock marker comments copied from external sources,
    /// matching stripOwnedSectionMarkers in src/lib/owned-sections.ts.
    /// </summary>
    public static string StripOwnedSectionMarkers(string content)
    {
        if (string.IsNullOrEmpty(content)) return string.Empty;
        return HtmlCommentRegex().Replace(content, match =>
        {
            var inner = match.Groups[1].Value.Trim();
            return OwnedMarkerInnerRegex().IsMatch(inner) ? string.Empty : match.Value;
        });
    }
}
