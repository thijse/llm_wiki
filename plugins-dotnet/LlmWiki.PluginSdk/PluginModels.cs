using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace LlmWiki.PluginSdk;

public sealed class PluginConfigurationException(string message) : Exception(message);

public sealed record PluginFolderEntryDto(
    string Path,
    bool IncludeSubdirs);

public sealed record CommonConnectorConfigDto(
    string DataClass,
    int LookbackDays,
    bool ConfirmLargeDelete,
    bool UseAiTriage,
    string ModelRole,
    string SourceFolder);

public sealed record WikiPageReadDto(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("content")] string Content,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("recentChanges")] IReadOnlyList<RecentChangeDto>? RecentChanges = null);

/// <summary>A recent change to a page by another author. Don't undo it without new evidence.</summary>
public sealed record RecentChangeDto(
    [property: JsonPropertyName("time")] string Time,
    [property: JsonPropertyName("author")] string Author,
    [property: JsonPropertyName("action")] string Action,
    [property: JsonPropertyName("reason")] string? Reason = null,
    [property: JsonPropertyName("activity")] string? Activity = null);

public sealed record HealthStatus(
    [property: JsonPropertyName("healthy")] bool Healthy,
    [property: JsonPropertyName("reason")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Reason = null);

public sealed record SourceRecordDto(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("content")] string Content,
    [property: JsonPropertyName("date")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Date = null,
    [property: JsonPropertyName("relativePath")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? RelativePath = null,
    [property: JsonPropertyName("dataClass")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? DataClass = null,
    [property: JsonPropertyName("tags")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? Tags = null,
    [property: JsonPropertyName("people")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? People = null,
    [property: JsonPropertyName("projects")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? Projects = null);

public sealed record SourceBatchRequestDto(
    [property: JsonPropertyName("records")] IReadOnlyList<SourceRecordDto> Records,
    [property: JsonPropertyName("checkpoint")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Checkpoint = null,
    [property: JsonPropertyName("listingMode")] string ListingMode = "cursor",
    [property: JsonPropertyName("completeListing")] bool CompleteListing = false,
    [property: JsonPropertyName("deletedIds")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? DeletedIds = null,
    [property: JsonPropertyName("confirmLargeDelete")] bool ConfirmLargeDelete = false);

public sealed record SourceReceiptDto(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("reason")] string? Reason = null);

public sealed record SourceBatchResultDto(
    [property: JsonPropertyName("receipts")] IReadOnlyList<SourceReceiptDto> Receipts,
    [property: JsonPropertyName("checkpoint")] string? Checkpoint = null,
    [property: JsonPropertyName("deletedPaths")] IReadOnlyList<string>? DeletedPaths = null,
    [property: JsonPropertyName("heldDeletions")] IReadOnlyList<string>? HeldDeletions = null,
    [property: JsonPropertyName("warnings")] IReadOnlyList<string>? Warnings = null);

public sealed record IndexEntryDto(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("description")] string? Description = null,
    [property: JsonPropertyName("priority")] int Priority = 0);

public sealed record ChangeSubmissionDto(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("reason")] string Reason,
    [property: JsonPropertyName("action")] string Action = "write",
    [property: JsonPropertyName("mode")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Mode = null,
    [property: JsonPropertyName("content")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Content = null,
    [property: JsonPropertyName("baseVersion")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? BaseVersion = null,
    [property: JsonPropertyName("evidence")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? Evidence = null);

public sealed record PluginRunResult(
    string? Summary = null,
    IReadOnlyDictionary<string, double>? Stats = null,
    string? NeedsAttention = null);

public interface ILlmWikiPlugin
{
    Task<HealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken);
    Task<PluginRunResult> ExecuteAsync(PluginRunContext context, CancellationToken cancellationToken);
}

public sealed class PluginRunContext
{
    private readonly Func<string, object?, CancellationToken, Task<JsonElement>> _requestAsync;
    private readonly Action<string, object?> _notify;

    internal PluginRunContext(
        string runId,
        string pluginId,
        string command,
        bool dryRun,
        string projectPath,
        JsonElement configuration,
        IReadOnlyDictionary<string, string> prompts,
        IReadOnlyDictionary<string, string> credentials,
        JsonElement input,
        Func<string, object?, CancellationToken, Task<JsonElement>> requestAsync,
        Action<string, object?> notify,
        string trigger = "")
    {
        Trigger = trigger;
        RunId = runId;
        PluginId = pluginId;
        Command = command;
        DryRun = dryRun;
        ProjectPath = projectPath;
        Configuration = configuration;
        Prompts = prompts;
        Credentials = credentials;
        Input = input;
        _requestAsync = requestAsync;
        _notify = notify;
    }

    public string RunId { get; }
    public string PluginId { get; }
    public string Command { get; }
    public bool DryRun { get; }
    public string ProjectPath { get; }
    public JsonElement Configuration { get; }
    public IReadOnlyDictionary<string, string> Prompts { get; }
    public IReadOnlyDictionary<string, string> Credentials { get; }
    public JsonElement Input { get; }
    /// <summary>Why the run started, for example "manual", "preview" or an event such as "after ingest".</summary>
    public string Trigger { get; }

    public string GetConfigString(string key, string fallback = "")
    {
        if (Configuration.ValueKind == JsonValueKind.Object &&
            Configuration.TryGetProperty(key, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString() ?? fallback;
        }
        return fallback;
    }

    public int GetConfigInt(string key, int fallback)
    {
        if (Configuration.ValueKind == JsonValueKind.Object &&
            Configuration.TryGetProperty(key, out var prop) &&
            prop.TryGetInt32(out var val))
        {
            return val;
        }
        return fallback;
    }

    public bool GetConfigBool(string key, bool fallback = false)
    {
        if (Configuration.ValueKind == JsonValueKind.Object &&
            Configuration.TryGetProperty(key, out var prop))
        {
            if (prop.ValueKind == JsonValueKind.True) return true;
            if (prop.ValueKind == JsonValueKind.False) return false;
        }
        return fallback;
    }

    public void ReportProgress(string message, int? completed = null, int? total = null)
    {
        _notify("run.progress", new
        {
            runId = RunId,
            message,
            completed,
            total
        });
    }

    public void Log(string text, string level = "info")
    {
        _notify("run.log", new { runId = RunId, text, level });
    }

    public void Heartbeat()
    {
        _notify("run.heartbeat", new { runId = RunId });
    }

    public async Task<JsonElement> ReadStateAsync(CancellationToken ct = default)
    {
        var reply = await _requestAsync("state.read", new { }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object && reply.TryGetProperty("state", out var st)
            ? st.Clone()
            : JsonDocument.Parse("{}").RootElement.Clone();
    }

    public async Task WriteStateAsync(object state, CancellationToken ct = default)
    {
        await _requestAsync("state.write", new { state }, ct).ConfigureAwait(false);
    }

    public async Task<SourceBatchResultDto> SubmitSourcesAsync(
        SourceBatchRequestDto batch,
        CancellationToken ct = default)
    {
        var reply = await _requestAsync("sources.submit", batch, ct).ConfigureAwait(false);
        return reply.Deserialize<SourceBatchResultDto>()
               ?? new SourceBatchResultDto(Array.Empty<SourceReceiptDto>());
    }

    public async Task<string> GenerateModelTextAsync(
        string userPrompt,
        string? systemPrompt = null,
        string role = "light",
        string dataClass = "internal",
        int? maxTokens = null,
        CancellationToken ct = default)
    {
        var reply = await _requestAsync(
            "models.generate",
            new { role, systemPrompt, userPrompt, dataClass, maxTokens },
            ct).ConfigureAwait(false);
        return reply.TryGetProperty("text", out var t) ? (t.GetString() ?? string.Empty) : string.Empty;
    }

    public async Task SubmitChangesAsync(
        IReadOnlyList<ChangeSubmissionDto> changes,
        string? defaultMode = null,
        CancellationToken ct = default)
    {
        await _requestAsync("changes.submit", new { changes, defaultMode }, ct).ConfigureAwait(false);
    }

    /// <summary>Replaces all of this plugin's entries in index.md and overview.md (capability "index.register").</summary>
    public async Task<int> RegisterIndexEntriesAsync(
        IReadOnlyList<IndexEntryDto> entries,
        CancellationToken ct = default)
    {
        var reply = await _requestAsync("index.register", new { entries }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object &&
               reply.TryGetProperty("pagesWritten", out var n) &&
               n.TryGetInt32(out var count)
            ? count
            : 0;
    }

    public async Task<bool> WriteMediaAsync(
        string relativeMediaPath,
        byte[] bytes,
        CancellationToken ct = default)
    {
        var base64 = Convert.ToBase64String(bytes);
        var reply = await _requestAsync(
            "wiki.writeMedia",
            new { path = relativeMediaPath, base64 },
            ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object &&
               reply.TryGetProperty("written", out var w) &&
               w.ValueKind == JsonValueKind.True;
    }

    public async Task<IReadOnlyList<string>> ListWikiPagesAsync(CancellationToken ct = default)
    {
        var reply = await _requestAsync("wiki.list", new { }, ct).ConfigureAwait(false);
        if (reply.ValueKind == JsonValueKind.Object &&
            reply.TryGetProperty("paths", out var arr) &&
            arr.ValueKind == JsonValueKind.Array)
        {
            return arr.EnumerateArray()
                .Where(e => e.ValueKind == JsonValueKind.String)
                .Select(e => e.GetString()!)
                .ToList();
        }
        return Array.Empty<string>();
    }

    public async Task<WikiPageReadDto> ReadWikiPageAsync(string path, CancellationToken ct = default)
    {
        var reply = await _requestAsync("wiki.read", new { path }, ct).ConfigureAwait(false);
        return reply.Deserialize<WikiPageReadDto>()
               ?? throw new InvalidOperationException($"Invalid wiki.read reply for {path}");
    }

    public async Task<JsonElement> ReadManagedFileAsync(string id, CancellationToken ct = default)
    {
        var reply = await _requestAsync("files.read", new { id }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object && reply.TryGetProperty("data", out var data)
            ? data.Clone()
            : JsonDocument.Parse("{}").RootElement.Clone();
    }

    public async Task WriteManagedFileAsync(string id, object data, CancellationToken ct = default)
    {
        await _requestAsync("files.write", new { id, data }, ct).ConfigureAwait(false);
    }

    public CommonConnectorConfigDto GetCommonConnectorConfig(params string[] folderKeys)
    {
        var keys = folderKeys.Length > 0 ? folderKeys : new[] { "sourceFolder", "exportFolder", "reposRoot" };
        var folder = string.Empty;
        foreach (var k in keys)
        {
            var v = GetConfigString(k).Trim();
            if (!string.IsNullOrEmpty(v))
            {
                folder = v;
                break;
            }
        }

        var dc = GetConfigString("dataClass", "internal");
        if (dc is not ("public" or "internal" or "restricted" or "confidential"))
        {
            dc = "internal";
        }
        if (dc == "confidential") dc = "restricted";

        var role = GetConfigString("modelRole", "light");
        if (role is not ("light" or "heavy" or "vision"))
        {
            role = "light";
        }

        return new CommonConnectorConfigDto(
            DataClass: dc,
            LookbackDays: Math.Clamp(GetConfigInt("lookbackDays", 30), 1, 3650),
            ConfirmLargeDelete: GetConfigBool("confirmLargeDelete", false),
            UseAiTriage: GetConfigBool("useAiTriage", false),
            modelRole_or_default(role),
            SourceFolder: folder);

        static string modelRole_or_default(string r) => r;
    }

    public IReadOnlyList<PluginFolderEntryDto> GetConfiguredFolders(params string[] folderKeys)
    {
        var keys = folderKeys.Length > 0
            ? folderKeys
            : new[] { "folders", "reposFolders", "sourceFolders", "reposRoot", "exportFolder", "sourceFolder" };
        var result = new List<PluginFolderEntryDto>();
        var seen = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

        void AddEntry(string? rawPath, bool includeSubdirs)
        {
            if (string.IsNullOrWhiteSpace(rawPath)) return;
            var trimmed = rawPath.Trim();
            var normKey = trimmed.Replace('\\', '/').TrimEnd('/');
            if (seen.TryGetValue(normKey, out var idx))
            {
                if (includeSubdirs && !result[idx].IncludeSubdirs)
                {
                    result[idx] = result[idx] with { IncludeSubdirs = true };
                }
                return;
            }
            seen[normKey] = result.Count;
            result.Add(new PluginFolderEntryDto(trimmed, includeSubdirs));
        }

        if (Configuration.ValueKind == JsonValueKind.Object)
        {
            foreach (var key in keys)
            {
                if (!Configuration.TryGetProperty(key, out var prop)) continue;
                if (prop.ValueKind == JsonValueKind.String)
                {
                    AddEntry(prop.GetString(), false);
                }
                else if (prop.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in prop.EnumerateArray())
                    {
                        if (item.ValueKind == JsonValueKind.String)
                        {
                            AddEntry(item.GetString(), false);
                        }
                        else if (item.ValueKind == JsonValueKind.Object &&
                                 item.TryGetProperty("path", out var pProp) &&
                                 pProp.ValueKind == JsonValueKind.String)
                        {
                            var sub = item.TryGetProperty("includeSubdirs", out var sProp) &&
                                      sProp.ValueKind == JsonValueKind.True;
                            AddEntry(pProp.GetString(), sub);
                        }
                    }
                }
            }
        }
        return result;
    }

    public static IReadOnlyList<string> SplitCsvList(string raw) =>
        raw.Split(new[] { ',', '\n', '\r' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    public async Task<DateTimeOffset> ReadCursorUtcAsync(
        string cursorProperty,
        int lookbackDays,
        CancellationToken ct = default)
    {
        var fallback = DateTimeOffset.UtcNow.AddDays(-Math.Clamp(lookbackDays, 1, 3650));
        var state = await ReadStateAsync(ct).ConfigureAwait(false);
        if (state.ValueKind == JsonValueKind.Object &&
            state.TryGetProperty(cursorProperty, out var prop) &&
            prop.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(prop.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed))
        {
            return parsed;
        }
        return fallback;
    }

    public async Task<PluginRunResult> SubmitConnectorBatchAsync(
        IReadOnlyList<SourceRecordDto> records,
        string checkpoint,
        string itemLabel = "item",
        string? emptyLabel = null,
        int? totalSourceItems = null,
        string listingMode = "cursor",
        bool completeListing = false,
        bool confirmLargeDelete = false,
        object? nextState = null,
        CancellationToken ct = default)
    {
        var itemCount = totalSourceItems ?? records.Count;
        var statKey = $"{itemLabel}sRead";
        if (DryRun)
        {
            return new PluginRunResult(
                Summary: $"Preview: {itemCount} {itemLabel}(s) grouped into {records.Count} source file(s)",
                Stats: new Dictionary<string, double>
                {
                    [statKey] = itemCount,
                    ["sourceFiles"] = records.Count
                });
        }

        var accepted = 0;
        var unchanged = 0;
        var held = 0;
        if (records.Count > 0 || completeListing)
        {
            ReportProgress($"Submitting {records.Count} {itemLabel} source record(s)", 1, 1);
            var batchResult = await SubmitSourcesAsync(
                new SourceBatchRequestDto(
                    Records: records,
                    Checkpoint: checkpoint,
                    ListingMode: listingMode,
                    CompleteListing: completeListing,
                    ConfirmLargeDelete: confirmLargeDelete),
                ct).ConfigureAwait(false);

            accepted = batchResult.Receipts.Count(r => r.Status is "accepted" or "waiting-for-project");
            unchanged = batchResult.Receipts.Count(r => r.Status == "unchanged");
            held = batchResult.HeldDeletions?.Count ?? 0;
        }

        if (nextState is not null)
        {
            await WriteStateAsync(nextState, ct).ConfigureAwait(false);
        }

        var heldSuffix = held > 0 ? $", {held} deletion(s) held" : string.Empty;
        var zeroLabel = emptyLabel ?? itemLabel;
        var summary = itemCount == 0 && accepted == 0 && held == 0
            ? $"No new {zeroLabel}s since last sync"
            : $"Synced {itemCount} {itemLabel}(s): {accepted} new/updated source(s), {unchanged} unchanged{heldSuffix}";

        var stats = new Dictionary<string, double>
        {
            [statKey] = itemCount,
            ["sourcesAccepted"] = accepted,
            ["sourcesUnchanged"] = unchanged
        };
        if (held > 0) stats["deletionsHeld"] = held;

        var needsAttention = held > 0
            ? $"Held back {held} deletion(s) because more than 10% of sources disappeared at once. Turn on \"Confirm bulk deletions\" in plugin settings to remove them."
            : null;

        return new PluginRunResult(summary, stats, needsAttention);
    }
}
