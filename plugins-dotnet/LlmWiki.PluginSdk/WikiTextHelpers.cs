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
}
