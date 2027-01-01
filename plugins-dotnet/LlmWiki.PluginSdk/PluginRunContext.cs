using System.Globalization;
using System.Text.Json;

namespace LlmWiki.PluginSdk;

internal delegate Task<JsonElement> PluginRequestAsync(string method, object? parameters, CancellationToken ct);

/// <summary>
/// Run context handed to C# plugins. Mirrors <c>PluginRunContext</c> in src/plugin-sdk/index.ts:
/// <c>ctx.wiki.read(...)</c> in TypeScript is <c>context.Wiki.ReadAsync(...)</c> here.
/// </summary>
public sealed class PluginRunContext
{
    private readonly Action<string, object?> _notify;

    internal PluginRunContext(
        string runId,
        string pluginId,
        string command,
        bool dryRun,
        string projectPath,
        JsonElement config,
        IReadOnlyDictionary<string, string> prompts,
        IReadOnlyDictionary<string, string> credentials,
        JsonElement input,
        PluginRequestAsync requestAsync,
        Action<string, object?> notify,
        string trigger = "")
    {
        Trigger = trigger;
        RunId = runId;
        PluginId = pluginId;
        Command = command;
        DryRun = dryRun;
        ProjectPath = projectPath;
        Config = config;
        Prompts = prompts;
        Credentials = credentials;
        Input = input;
        _notify = notify;
        Wiki = new PluginWikiService(requestAsync);
        Models = new PluginModelsService(requestAsync);
        Changes = new PluginChangesService(requestAsync);
        Index = new PluginIndexService(requestAsync);
        Sources = new PluginSourcesService(requestAsync);
        Staging = new PluginStagingService(requestAsync);
        Attachments = new PluginAttachmentsService(requestAsync);
        Files = new PluginFilesService(requestAsync);
        State = new PluginStateService(requestAsync);
    }

    public string RunId { get; }
    public string PluginId { get; }
    public string Command { get; }
    public bool DryRun { get; }
    public string ProjectPath { get; }
    public JsonElement Config { get; }
    public IReadOnlyDictionary<string, string> Prompts { get; }
    public IReadOnlyDictionary<string, string> Credentials { get; }
    public JsonElement Input { get; }
    /// <summary>Why the run started, for example "manual", "preview" or an event such as "after ingest".</summary>
    public string Trigger { get; }

    public PluginWikiService Wiki { get; }
    public PluginModelsService Models { get; }
    public PluginChangesService Changes { get; }
    public PluginIndexService Index { get; }
    public PluginSourcesService Sources { get; }
    public PluginStagingService Staging { get; }
    public PluginAttachmentsService Attachments { get; }
    public PluginFilesService Files { get; }
    public PluginStateService State { get; }

    public void Progress(string? message = null, int? completed = null, int? total = null, IReadOnlyDictionary<string, double>? stats = null)
    {
        _notify("run.progress", new { runId = RunId, message, completed, total, stats });
    }

    public void Log(string text, string level = "info")
    {
        _notify("run.log", new { runId = RunId, text, level });
    }

    public void Heartbeat()
    {
        _notify("run.heartbeat", new { runId = RunId });
    }

    public string GetConfigString(string key, string fallback = "")
    {
        if (Config.ValueKind == JsonValueKind.Object &&
            Config.TryGetProperty(key, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString() ?? fallback;
        }
        return fallback;
    }

    public int GetConfigInt(string key, int fallback)
    {
        if (Config.ValueKind == JsonValueKind.Object &&
            Config.TryGetProperty(key, out var prop) &&
            prop.TryGetInt32(out var val))
        {
            return val;
        }
        return fallback;
    }

    public bool GetConfigBool(string key, bool fallback = false)
    {
        if (Config.ValueKind == JsonValueKind.Object &&
            Config.TryGetProperty(key, out var prop))
        {
            if (prop.ValueKind == JsonValueKind.True) return true;
            if (prop.ValueKind == JsonValueKind.False) return false;
        }
        return fallback;
    }

    public async Task<DateTimeOffset> ReadCursorUtcAsync(
        string cursorProperty,
        int lookbackDays,
        CancellationToken ct = default)
    {
        var fallback = DateTimeOffset.UtcNow.AddDays(-Math.Clamp(lookbackDays, 1, 3650));
        var state = await State.ReadAsync(ct).ConfigureAwait(false);
        if (state.ValueKind == JsonValueKind.Object &&
            state.TryGetProperty(cursorProperty, out var prop) &&
            prop.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(prop.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed))
        {
            return parsed;
        }
        return fallback;
    }
}

public sealed class PluginWikiService
{
    private readonly PluginRequestAsync _request;
    internal PluginWikiService(PluginRequestAsync request) => _request = request;

    public async Task<IReadOnlyList<string>> ListAsync(CancellationToken ct = default)
    {
        var reply = await _request("wiki.list", new { }, ct).ConfigureAwait(false);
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

    public async Task<PluginPageRead> ReadAsync(string path, CancellationToken ct = default)
    {
        var reply = await _request("wiki.read", new { path }, ct).ConfigureAwait(false);
        return reply.Deserialize<PluginPageRead>()
               ?? throw new InvalidOperationException($"Invalid wiki.read reply for {path}");
    }

    public async Task<JsonElement> SearchAsync(
        string query,
        int? topK = null,
        bool? includeContent = null,
        string? method = null,
        IReadOnlyList<string>? types = null,
        IReadOnlyList<string>? folders = null,
        string? dateFrom = null,
        string? dateTo = null,
        CancellationToken ct = default)
    {
        var reply = await _request(
            "wiki.search",
            new { query, topK, includeContent, method, types, folders, dateFrom, dateTo },
            ct).ConfigureAwait(false);
        return reply.Clone();
    }

    public async Task<JsonElement> GraphAsync(string path, CancellationToken ct = default)
    {
        var reply = await _request("wiki.graph", new { path }, ct).ConfigureAwait(false);
        return reply.Clone();
    }

    public async Task<JsonElement> ReadinessAsync(IReadOnlyList<string> paths, CancellationToken ct = default)
    {
        var reply = await _request("wiki.readiness", new { paths }, ct).ConfigureAwait(false);
        return reply.Clone();
    }

    public async Task<PluginMediaWriteResult> WriteMediaAsync(string path, byte[] bytes, CancellationToken ct = default)
    {
        var reply = await _request(
            "wiki.writeMedia",
            new { path, base64 = Convert.ToBase64String(bytes) },
            ct).ConfigureAwait(false);
        return new PluginMediaWriteResult(
            Path: reply.TryGetProperty("path", out var p) ? p.GetString() ?? path : path,
            Written: IsTrue(reply, "written"),
            Unchanged: IsTrue(reply, "unchanged"),
            DryRun: IsTrue(reply, "dryRun"));
    }

    private static bool IsTrue(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object &&
        obj.TryGetProperty(name, out var v) &&
        v.ValueKind == JsonValueKind.True;
}

public sealed class PluginModelsService
{
    private readonly PluginRequestAsync _request;
    internal PluginModelsService(PluginRequestAsync request) => _request = request;

    public async Task<PluginModelResult> GenerateAsync(
        string userPrompt,
        string? systemPrompt = null,
        string role = "light",
        string dataClass = "internal",
        int? maxTokens = null,
        CancellationToken ct = default)
    {
        var reply = await _request(
            "models.generate",
            new { role, systemPrompt, userPrompt, dataClass, maxTokens },
            ct).ConfigureAwait(false);
        return ToResult(reply, role);
    }

    public async Task<PluginModelResult> DescribeImageAsync(
        byte[] imageBytes,
        string mimeType = "image/png",
        string? prompt = null,
        string dataClass = "internal",
        int? maxTokens = null,
        CancellationToken ct = default)
    {
        var reply = await _request(
            "models.describeImage",
            new
            {
                imageBase64 = Convert.ToBase64String(imageBytes),
                mimeType,
                prompt,
                dataClass,
                maxTokens,
            },
            ct).ConfigureAwait(false);
        return ToResult(reply, "vision");
    }

    private static PluginModelResult ToResult(JsonElement reply, string fallbackRole)
    {
        string Get(string name, string fallback) =>
            reply.ValueKind == JsonValueKind.Object &&
            reply.TryGetProperty(name, out var v) &&
            v.ValueKind == JsonValueKind.String
                ? v.GetString() ?? fallback
                : fallback;
        return new PluginModelResult(Get("text", string.Empty), Get("role", fallbackRole), Get("provider", string.Empty), Get("model", string.Empty));
    }
}

public sealed class PluginChangesService
{
    private readonly PluginRequestAsync _request;
    internal PluginChangesService(PluginRequestAsync request) => _request = request;

    public async Task<IReadOnlyList<PluginChangeReceipt>> SubmitAsync(
        IReadOnlyList<PluginChange> changes,
        string? defaultMode = null,
        CancellationToken ct = default)
    {
        var reply = await _request("changes.submit", new { changes, defaultMode }, ct).ConfigureAwait(false);
        if (reply.ValueKind == JsonValueKind.Object &&
            reply.TryGetProperty("results", out var arr) &&
            arr.ValueKind == JsonValueKind.Array)
        {
            return arr.Deserialize<List<PluginChangeReceipt>>(PluginJson.Options) ?? new List<PluginChangeReceipt>();
        }
        return Array.Empty<PluginChangeReceipt>();
    }
}

public sealed class PluginIndexService
{
    private readonly PluginRequestAsync _request;
    internal PluginIndexService(PluginRequestAsync request) => _request = request;

    /// <summary>Replaces all of this plugin's entries in index.md and overview.md; returns the pages written.</summary>
    public async Task<int> RegisterAsync(IReadOnlyList<PluginIndexEntry> entries, CancellationToken ct = default)
    {
        var reply = await _request("index.register", new { entries }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object &&
               reply.TryGetProperty("pagesWritten", out var n) &&
               n.TryGetInt32(out var count)
            ? count
            : 0;
    }
}

public sealed class PluginSourcesService
{
    private readonly PluginRequestAsync _request;
    internal PluginSourcesService(PluginRequestAsync request) => _request = request;

    public async Task<PluginSourceBatchResult> SubmitAsync(PluginSourceBatchRequest batch, CancellationToken ct = default)
    {
        var reply = await _request("sources.submit", batch, ct).ConfigureAwait(false);
        return reply.Deserialize<PluginSourceBatchResult>()
               ?? new PluginSourceBatchResult(Array.Empty<PluginSourceReceipt>());
    }

    public async Task<JsonElement> StatusAsync(string pathOrId, CancellationToken ct = default)
    {
        var reply = await _request("sources.status", new { path = pathOrId }, ct).ConfigureAwait(false);
        return reply.Clone();
    }

    /// <summary>Triages candidates with the host prompt; see the overload with a request for the other options.</summary>
    public Task<IReadOnlyList<PluginTriageDecision>> TriageAsync(
        IReadOnlyList<PluginTriageCandidate> candidates,
        bool useAi = false,
        CancellationToken ct = default) =>
        TriageAsync(new PluginTriageRequest(candidates, useAi), ct);

    /// <summary>Asks the host to triage the candidates with the rules, saved verdicts and, when asked, the model.</summary>
    public async Task<IReadOnlyList<PluginTriageDecision>> TriageAsync(
        PluginTriageRequest request,
        CancellationToken ct = default)
    {
        var reply = await _request("sources.triage", request, ct).ConfigureAwait(false);
        if (reply.ValueKind == JsonValueKind.Object &&
            reply.TryGetProperty("decisions", out var arr) &&
            arr.ValueKind == JsonValueKind.Array)
        {
            return arr.Deserialize<List<PluginTriageDecision>>(PluginJson.Options) ?? new List<PluginTriageDecision>();
        }
        return Array.Empty<PluginTriageDecision>();
    }
}

public sealed class PluginStagingService
{
    private readonly PluginRequestAsync _request;
    internal PluginStagingService(PluginRequestAsync request) => _request = request;

    public async Task<PluginStagingItem?> ReadAsync(string id, CancellationToken ct = default)
    {
        var reply = await _request("staging.read", new { id }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object &&
               reply.TryGetProperty("item", out var item) &&
               item.ValueKind == JsonValueKind.Object
            ? item.Deserialize<PluginStagingItem>(PluginJson.Options)
            : null;
    }

    public async Task WriteAsync(
        string id,
        object data,
        int? messageCount = null,
        int? attachmentCount = null,
        string? latestIso = null,
        CancellationToken ct = default)
    {
        await _request(
            "staging.write",
            new { id, data, messageCount, attachmentCount, latestIso },
            ct).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<PluginStagingItem>> ListAsync(CancellationToken ct = default)
    {
        var reply = await _request("staging.list", new { }, ct).ConfigureAwait(false);
        if (reply.ValueKind == JsonValueKind.Object &&
            reply.TryGetProperty("items", out var arr) &&
            arr.ValueKind == JsonValueKind.Array)
        {
            return arr.Deserialize<List<PluginStagingItem>>(PluginJson.Options) ?? new List<PluginStagingItem>();
        }
        return Array.Empty<PluginStagingItem>();
    }
}

public sealed class PluginAttachmentsService
{
    private readonly PluginRequestAsync _request;
    internal PluginAttachmentsService(PluginRequestAsync request) => _request = request;

    public async Task<PluginAttachmentResult> ProcessAsync(
        string name,
        byte[]? bytes = null,
        string? textContent = null,
        string? mimeType = null,
        string dataClass = "internal",
        CancellationToken ct = default)
    {
        var reply = await _request(
            "attachments.process",
            new
            {
                name,
                mimeType,
                base64 = bytes is not null ? Convert.ToBase64String(bytes) : null,
                textContent,
                sizeBytes = bytes?.Length,
                dataClass,
            },
            ct).ConfigureAwait(false);
        return reply.Deserialize<PluginAttachmentResult>(PluginJson.Options)
               ?? new PluginAttachmentResult(name, false, "skipped", Reason: "Invalid attachments.process reply");
    }
}

public sealed class PluginFilesService
{
    private readonly PluginRequestAsync _request;
    internal PluginFilesService(PluginRequestAsync request) => _request = request;

    public async Task<PluginManagedFile> ReadAsync(string id, CancellationToken ct = default)
    {
        var reply = await _request("files.read", new { id }, ct).ConfigureAwait(false);
        return ToManagedFile(reply, id);
    }

    public async Task<PluginManagedFile> WriteAsync(string id, object data, CancellationToken ct = default)
    {
        var reply = await _request("files.write", new { id, data }, ct).ConfigureAwait(false);
        return ToManagedFile(reply, id);
    }

    private static PluginManagedFile ToManagedFile(JsonElement reply, string id)
    {
        if (reply.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException($"Invalid files reply for \"{id}\"");
        }
        string Str(string name, string fallback) =>
            reply.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? fallback : fallback;
        var data = reply.TryGetProperty("data", out var d) ? d.Clone() : JsonDocument.Parse("{}").RootElement.Clone();
        var exists = !reply.TryGetProperty("exists", out var e) || e.ValueKind != JsonValueKind.False;
        return new PluginManagedFile(Str("id", id), Str("path", id), exists, Str("text", string.Empty), data);
    }
}

public sealed class PluginStateService
{
    private readonly PluginRequestAsync _request;
    internal PluginStateService(PluginRequestAsync request) => _request = request;

    public async Task<JsonElement> ReadAsync(CancellationToken ct = default)
    {
        var reply = await _request("state.read", new { }, ct).ConfigureAwait(false);
        return reply.ValueKind == JsonValueKind.Object && reply.TryGetProperty("state", out var st)
            ? st.Clone()
            : JsonDocument.Parse("{}").RootElement.Clone();
    }

    public async Task WriteAsync(object nextState, CancellationToken ct = default)
    {
        await _request("state.write", new { state = nextState }, ct).ConfigureAwait(false);
    }
}
