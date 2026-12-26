using System.Text.Json;
using System.Text.Json.Serialization;

namespace LlmWiki.PluginSdk;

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
        Action<string, object?> notify)
    {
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
}
