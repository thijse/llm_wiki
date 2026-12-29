using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LlmWiki.PluginSdk;

public sealed record ExtractedJsonComments(
    string Header,
    IReadOnlyDictionary<string, string> PropertyComments,
    IReadOnlyDictionary<string, string> ItemCommentsById,
    string Footer);

/// <summary>
/// Comment-tolerant and comment-preserving JSON (JSONC) reader and writer for C# plugins.
/// Matches the TypeScript implementation in src/lib/commented-json.ts.
/// </summary>
public static class CommentedJson
{
    private static readonly JsonSerializerOptions IndentedOptions = new()
    {
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static string StripBom(string text) =>
        text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text;

    public static string StripJsonComments(string rawText)
    {
        var input = StripBom(rawText);
        var len = input.Length;
        var chars = new char[len];
        var inString = false;
        var i = 0;

        while (i < len)
        {
            var ch = input[i];
            if (inString)
            {
                chars[i] = ch;
                if (ch == '\\' && i + 1 < len)
                {
                    chars[i + 1] = input[i + 1];
                    i += 2;
                    continue;
                }
                if (ch == '"') inString = false;
                i += 1;
                continue;
            }

            if (ch == '"')
            {
                inString = true;
                chars[i] = ch;
                i += 1;
                continue;
            }

            if (ch == '/' && i + 1 < len && input[i + 1] == '/')
            {
                chars[i] = ' ';
                chars[i + 1] = ' ';
                i += 2;
                while (i < len && input[i] != '\n')
                {
                    chars[i] = input[i] == '\r' ? '\r' : ' ';
                    i += 1;
                }
                continue;
            }

            if (ch == '/' && i + 1 < len && input[i + 1] == '*')
            {
                chars[i] = ' ';
                chars[i + 1] = ' ';
                i += 2;
                while (i < len)
                {
                    if (input[i] == '*' && i + 1 < len && input[i + 1] == '/')
                    {
                        chars[i] = ' ';
                        chars[i + 1] = ' ';
                        i += 2;
                        break;
                    }
                    var c = input[i];
                    chars[i] = c is '\n' or '\r' ? c : ' ';
                    i += 1;
                }
                continue;
            }

            chars[i] = ch;
            i += 1;
        }

        // Blank out trailing commas before } or ] outside strings.
        inString = false;
        i = 0;
        while (i < len)
        {
            var ch = chars[i];
            if (inString)
            {
                if (ch == '\\' && i + 1 < len)
                {
                    i += 2;
                    continue;
                }
                if (ch == '"') inString = false;
                i += 1;
                continue;
            }
            if (ch == '"')
            {
                inString = true;
                i += 1;
                continue;
            }
            if (ch == ',')
            {
                var j = i + 1;
                while (j < len && chars[j] is ' ' or '\t' or '\r' or '\n') j += 1;
                if (j < len && chars[j] is '}' or ']')
                {
                    chars[i] = ' ';
                }
            }
            i += 1;
        }

        return new string(chars);
    }

    public static JsonDocument ParseDocument(string rawText) =>
        JsonDocument.Parse(StripJsonComments(rawText));

    public static (JsonElement Parsed, string FormattedText) EnsureCommentHeaderOnRawJson(
        string rawText,
        IEnumerable<string>? defaultHeader = null)
    {
        using var doc = ParseDocument(rawText);
        var parsed = doc.RootElement.Clone();
        var normalized = StripBom(rawText).Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd();
        var existing = ExtractJsonComments(normalized);
        var header = FormatCommentBlock(defaultHeader);
        return string.IsNullOrEmpty(existing.Header) && !string.IsNullOrEmpty(header)
            ? (parsed, $"{header}\n{normalized.TrimStart()}\n")
            : (parsed, $"{normalized}\n");
    }

    public static T? ParseCommentedJson<T>(string rawText, JsonSerializerOptions? options = null) =>
        JsonSerializer.Deserialize<T>(StripJsonComments(rawText), options);

    public static string FormatCommentBlock(IEnumerable<string>? lines)
    {
        if (lines is null) return string.Empty;
        var rawLines = lines
            .SelectMany(l => l.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n'))
            .ToList();
        while (rawLines.Count > 0 && string.IsNullOrWhiteSpace(rawLines[0])) rawLines.RemoveAt(0);
        while (rawLines.Count > 0 && string.IsNullOrWhiteSpace(rawLines[^1])) rawLines.RemoveAt(rawLines.Count - 1);
        if (rawLines.Count == 0) return string.Empty;

        return string.Join("\n", rawLines.Select(line =>
        {
            var trimmedEnd = line.TrimEnd();
            var trimmed = trimmedEnd.TrimStart();
            if (trimmed.StartsWith("//", StringComparison.Ordinal) ||
                trimmed.StartsWith("/*", StringComparison.Ordinal) ||
                trimmed.StartsWith("*", StringComparison.Ordinal))
            {
                return trimmedEnd;
            }
            return trimmed.Length == 0 ? "//" : $"// {trimmed}";
        }));
    }

    private static string DedentCommentBlock(IReadOnlyList<string> lines)
    {
        var cleaned = lines.Select(l => l.TrimEnd()).ToList();
        var minIndent = int.MaxValue;
        foreach (var line in cleaned)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            var count = 0;
            while (count < line.Length && line[count] is ' ' or '\t') count += 1;
            if (count < minIndent) minIndent = count;
        }
        if (minIndent is int.MaxValue or <= 0)
        {
            return string.Join("\n", cleaned);
        }
        return string.Join("\n", cleaned.Select(l =>
            string.IsNullOrWhiteSpace(l) ? string.Empty : l[Math.Min(minIndent, l.Length)..]));
    }

    private static bool IsStandaloneAt(string text, int pos)
    {
        var k = pos - 1;
        while (k >= 0 && text[k] is ' ' or '\t') k -= 1;
        return k < 0 || text[k] == '\n';
    }

    private static (string Value, int EndIdx) ReadJsonStringToken(string text, int startQuoteIdx)
    {
        var i = startQuoteIdx + 1;
        var len = text.Length;
        while (i < len)
        {
            var ch = text[i];
            if (ch == '\\')
            {
                i += 2;
                continue;
            }
            if (ch == '"')
            {
                var literal = text[startQuoteIdx..(i + 1)];
                try
                {
                    return (JsonSerializer.Deserialize<string>(literal) ?? string.Empty, i + 1);
                }
                catch
                {
                    return (literal[1..^1], i + 1);
                }
            }
            i += 1;
        }
        return (text[(startQuoteIdx + 1)..], len);
    }

    private sealed class Frame
    {
        public required char Kind { get; init; }
        public bool ExpectingKey { get; set; }
        public string? PendingItemComment { get; init; }
        public string? CapturedId { get; set; }
    }

    public static ExtractedJsonComments ExtractJsonComments(string? rawText)
    {
        var propComments = new Dictionary<string, string>(StringComparer.Ordinal);
        var itemComments = new Dictionary<string, string>(StringComparer.Ordinal);
        if (string.IsNullOrWhiteSpace(rawText))
        {
            return new ExtractedJsonComments(string.Empty, propComments, itemComments, string.Empty);
        }

        var text = StripBom(rawText).Replace("\r\n", "\n", StringComparison.Ordinal);
        var len = text.Length;
        var stack = new Stack<Frame>();
        var seenRoot = false;
        var rootClosed = false;
        var headerLines = new List<string>();
        var pendingLines = new List<string>();
        var footerLines = new List<string>();

        var i = 0;
        while (i < len)
        {
            var ch = text[i];
            if (ch is ' ' or '\t' or '\n')
            {
                i += 1;
                continue;
            }

            if (ch == '/' && i + 1 < len && text[i + 1] is '/' or '*')
            {
                var standalone = IsStandaloneAt(text, i);
                var start = i;
                if (text[i + 1] == '/')
                {
                    i += 2;
                    while (i < len && text[i] != '\n') i += 1;
                }
                else
                {
                    i += 2;
                    while (i < len && !(text[i] == '*' && i + 1 < len && text[i + 1] == '/')) i += 1;
                    if (i < len) i += 2;
                }
                var lineStart = start;
                while (lineStart > 0 && text[lineStart - 1] is ' ' or '\t') lineStart -= 1;
                var rawComment = text[(standalone ? lineStart : start)..i];
                if (!seenRoot) headerLines.Add(rawComment);
                else if (rootClosed) footerLines.Add(rawComment);
                else if (standalone) pendingLines.Add(rawComment);
                continue;
            }

            if (!seenRoot) seenRoot = true;

            if (ch == '{')
            {
                var parent = stack.Count > 0 ? stack.Peek() : null;
                var itemComment = parent?.Kind == '[' && pendingLines.Count > 0
                    ? DedentCommentBlock(pendingLines)
                    : null;
                pendingLines.Clear();
                stack.Push(new Frame { Kind = '{', ExpectingKey = true, PendingItemComment = itemComment });
                i += 1;
                continue;
            }

            if (ch == '[')
            {
                pendingLines.Clear();
                stack.Push(new Frame { Kind = '[' });
                i += 1;
                continue;
            }

            if (ch is '}' or ']')
            {
                pendingLines.Clear();
                if (stack.Count > 0)
                {
                    var closed = stack.Pop();
                    if (closed.Kind == '{' &&
                        !string.IsNullOrEmpty(closed.PendingItemComment) &&
                        !string.IsNullOrEmpty(closed.CapturedId) &&
                        !itemComments.ContainsKey(closed.CapturedId))
                    {
                        itemComments[closed.CapturedId] = closed.PendingItemComment;
                    }
                }
                if (stack.Count == 0 && seenRoot) rootClosed = true;
                i += 1;
                continue;
            }

            if (ch == ',')
            {
                pendingLines.Clear();
                if (stack.Count > 0 && stack.Peek().Kind == '{') stack.Peek().ExpectingKey = true;
                i += 1;
                continue;
            }

            if (ch == ':')
            {
                pendingLines.Clear();
                i += 1;
                continue;
            }

            if (ch == '"')
            {
                var (strVal, endIdx) = ReadJsonStringToken(text, i);
                i = endIdx;
                if (stack.Count > 0 && stack.Peek().Kind == '{' && stack.Peek().ExpectingKey)
                {
                    var top = stack.Peek();
                    top.ExpectingKey = false;
                    if (stack.Count == 1 && pendingLines.Count > 0)
                    {
                        propComments[strVal] = DedentCommentBlock(pendingLines);
                    }
                    pendingLines.Clear();

                    if (strVal == "id" && !string.IsNullOrEmpty(top.PendingItemComment) && top.CapturedId is null)
                    {
                        var k = i;
                        while (k < len && text[k] is ' ' or '\t' or '\n') k += 1;
                        if (k < len && text[k] == ':')
                        {
                            k += 1;
                            while (k < len && text[k] is ' ' or '\t' or '\n') k += 1;
                            if (k < len && text[k] == '"')
                            {
                                var (idVal, _) = ReadJsonStringToken(text, k);
                                if (!string.IsNullOrEmpty(idVal)) top.CapturedId = idVal;
                            }
                        }
                    }
                    continue;
                }
                pendingLines.Clear();
                continue;
            }

            pendingLines.Clear();
            while (i < len && text[i] is not (' ' or '\t' or '\n' or ',' or '}' or ']' or ':'))
            {
                i += 1;
            }
        }

        return new ExtractedJsonComments(
            headerLines.Count > 0 ? DedentCommentBlock(headerLines) : string.Empty,
            propComments,
            itemComments,
            footerLines.Count > 0 ? DedentCommentBlock(footerLines) : string.Empty);
    }

    private static IEnumerable<string> IndentMultiline(string block, string indent) =>
        block.Split('\n').Select(line => string.IsNullOrWhiteSpace(line) ? $"{indent}//" : $"{indent}{line}");

    public static string StringifyCommentedJson(
        object? value,
        IEnumerable<string>? defaultHeader = null,
        string? existingText = null)
    {
        var existing = ExtractJsonComments(existingText);
        var header = !string.IsNullOrEmpty(existing.Header)
            ? existing.Header
            : FormatCommentBlock(defaultHeader);

        var rawJson = JsonSerializer.Serialize(value, IndentedOptions)
            .Replace("\r\n", "\n", StringComparison.Ordinal);
        // Normalize empty arrays/objects `[\n]` or `{\n}` if any to match JS JSON.stringify.
        var lines = rawJson.Split('\n');
        var outLines = new List<string>(lines.Length + 8);

        for (var idx = 0; idx < lines.Length; idx += 1)
        {
            var line = lines[idx];

            if (existing.PropertyComments.Count > 0)
            {
                var propMatch = Regex.Match(line, @"^  (""(?:\\.|[^""\\])*""):\s");
                if (propMatch.Success)
                {
                    var propName = JsonSerializer.Deserialize<string>(propMatch.Groups[1].Value);
                    if (propName is not null && existing.PropertyComments.TryGetValue(propName, out var pComment))
                    {
                        outLines.AddRange(IndentMultiline(pComment, "  "));
                    }
                }
            }

            if (existing.ItemCommentsById.Count > 0)
            {
                var openObjMatch = Regex.Match(line, @"^( {2,})\{$");
                if (openObjMatch.Success)
                {
                    var objIndent = openObjMatch.Groups[1].Value;
                    var fieldIndent = objIndent + "  ";
                    string? foundId = null;
                    for (var look = idx + 1; look < lines.Length; look += 1)
                    {
                        var inner = lines[look];
                        if (inner == $"{objIndent}}}" || inner == $"{objIndent}}},") break;
                        if (inner.StartsWith(fieldIndent, StringComparison.Ordinal) &&
                            !inner.StartsWith(fieldIndent + "  ", StringComparison.Ordinal))
                        {
                            var idPrefix = fieldIndent + "\"id\": ";
                            if (inner.StartsWith(idPrefix + "\"", StringComparison.Ordinal))
                            {
                                var (idVal, _) = ReadJsonStringToken(inner, idPrefix.Length);
                                foundId = idVal;
                                break;
                            }
                        }
                    }
                    if (foundId is not null && existing.ItemCommentsById.TryGetValue(foundId, out var iComment))
                    {
                        outLines.AddRange(IndentMultiline(iComment, objIndent));
                    }
                }
            }

            outLines.Add(line);
        }

        var parts = new List<string>(3);
        if (!string.IsNullOrEmpty(header)) parts.Add(header);
        parts.Add(string.Join("\n", outLines));
        if (!string.IsNullOrEmpty(existing.Footer)) parts.Add(existing.Footer);
        return string.Join("\n", parts) + "\n";
    }
}
