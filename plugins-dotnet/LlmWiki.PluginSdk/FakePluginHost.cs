using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace LlmWiki.PluginSdk;

/// <summary>
/// In-memory fake host for testing any C# plugin end-to-end over the real JSON-RPC 2.0 wire protocol.
/// </summary>
public sealed class FakePluginHost
{
    private readonly List<PluginSourceBatchRequest> _submittedBatches = new();
    private readonly Dictionary<string, string> _mediaBase64 = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _wikiPages = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _managedFiles = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, JsonElement> _staging = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, JsonElement> _state = new();

    public IReadOnlyList<PluginSourceBatchRequest> SubmittedBatches => _submittedBatches;
    public IReadOnlyDictionary<string, string> WrittenMediaBase64 => _mediaBase64;
    public IDictionary<string, string> WikiPages => _wikiPages;
    public IDictionary<string, string> ManagedFiles => _managedFiles;
    public IReadOnlyDictionary<string, JsonElement> SavedState => _state;
    /// <summary>Source ids that sources.status reports as accepted (present in the wiki), for tests.</summary>
    public HashSet<string> AcceptedSourceIds { get; } = new(StringComparer.Ordinal);
    /// <summary>The parameters of every sources.triage request, for tests.</summary>
    public List<JsonElement> TriageRequests { get; } = new();

    public async Task<JsonElement> RunPluginOnceAsync(
        ILlmWikiPlugin plugin,
        string pluginId,
        string projectPath,
        object? configuration = null,
        string command = "run",
        bool dryRun = false)
    {
        await using var hostToPluginWrite = new AnonymousPipeServerStream(PipeDirection.Out);
        await using var pluginRead = new AnonymousPipeClientStream(PipeDirection.In, hostToPluginWrite.GetClientHandleAsString());
        await using var pluginToHostRead = new AnonymousPipeServerStream(PipeDirection.In);
        await using var pluginWrite = new AnonymousPipeClientStream(PipeDirection.Out, pluginToHostRead.GetClientHandleAsString());

        await using var hostWriter = new StreamWriter(hostToPluginWrite, new UTF8Encoding(false)) { AutoFlush = true };
        using var hostReader = new StreamReader(pluginToHostRead, new UTF8Encoding(false));
        using var pluginReader = new StreamReader(pluginRead, new UTF8Encoding(false));
        await using var pluginWriter = new StreamWriter(pluginWrite, new UTF8Encoding(false)) { AutoFlush = true };

        var workerHost = new PluginWorkerHost(plugin, pluginReader, pluginWriter, TextWriter.Null);
        var workerTask = workerHost.RunAsync();

        await hostWriter.WriteLineAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "initialize",
            @params = new { protocolVersion = 1, pluginId, projectPath }
        })).ConfigureAwait(false);
        _ = await ReadNextAsync(hostReader).ConfigureAwait(false);

        await hostWriter.WriteLineAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 2,
            method = "run.start",
            @params = new
            {
                runId = "run_test_1",
                command,
                dryRun,
                projectPath,
                configuration = configuration ?? new { }
            }
        })).ConfigureAwait(false);

        JsonElement finishParams = default;
        while (true)
        {
            var msg = await ReadNextAsync(hostReader).ConfigureAwait(false);
            if (msg.TryGetProperty("method", out var mp))
            {
                var method = mp.GetString();
                var hasId = msg.TryGetProperty("id", out var reqId);
                var reqParams = msg.TryGetProperty("params", out var p) ? p : default;

                if (method == "state.read" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { state = _state }).ConfigureAwait(false);
                }
                else if (method == "state.write" && hasId)
                {
                    if (reqParams.TryGetProperty("state", out var st) && st.ValueKind == JsonValueKind.Object)
                    {
                        var next = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
                        foreach (var prop in st.EnumerateObject())
                        {
                            next[prop.Name] = prop.Value.Clone();
                        }
                        _state = next;
                    }
                    await ReplyAsync(hostWriter, reqId, new { ok = true }).ConfigureAwait(false);
                }
                else if (method == "sources.submit" && hasId)
                {
                    var batch = reqParams.Deserialize<PluginSourceBatchRequest>();
                    if (batch is not null) _submittedBatches.Add(batch);
                    var receipts = (batch?.Records ?? Array.Empty<PluginSourceRecord>())
                        .Select(r => new PluginSourceReceipt(r.Id, r.RelativePath ?? r.Id, "accepted"))
                        .ToList();
                    await ReplyAsync(hostWriter, reqId, new PluginSourceBatchResult(receipts, batch?.Checkpoint)).ConfigureAwait(false);
                }
                else if (method == "wiki.writeMedia" && hasId)
                {
                    var mediaPath = reqParams.GetProperty("path").GetString() ?? string.Empty;
                    var b64 = reqParams.GetProperty("base64").GetString() ?? string.Empty;
                    _mediaBase64[mediaPath] = b64;
                    await ReplyAsync(hostWriter, reqId, new { path = mediaPath, written = true }).ConfigureAwait(false);
                }
                else if (method == "wiki.list" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { paths = _wikiPages.Keys.ToList() }).ConfigureAwait(false);
                }
                else if (method == "models.generate" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { text = "Generated text", role = "light", provider = "fake", model = "fake-model" }).ConfigureAwait(false);
                }
                else if (method == "models.describeImage" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { text = "Image description", role = "vision", provider = "fake", model = "fake-vision" }).ConfigureAwait(false);
                }
                else if (method == "staging.read" && hasId)
                {
                    var id = reqParams.GetProperty("id").GetString() ?? string.Empty;
                    await ReplyAsync(hostWriter, reqId, new { item = _staging.TryGetValue(id, out var st) ? (object)st : null }).ConfigureAwait(false);
                }
                else if (method == "staging.write" && hasId)
                {
                    var id = reqParams.GetProperty("id").GetString() ?? string.Empty;
                    _staging[id] = reqParams.Clone();
                    await ReplyAsync(hostWriter, reqId, new { item = reqParams.Clone() }).ConfigureAwait(false);
                }
                else if (method == "staging.list" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { items = _staging.Values.ToList() }).ConfigureAwait(false);
                }
                else if (method == "sources.triage" && hasId)
                {
                    TriageRequests.Add(reqParams.Clone());
                    var decisions = new List<object>();
                    if (reqParams.TryGetProperty("candidates", out var cands) && cands.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var c in cands.EnumerateArray())
                        {
                            var id = c.TryGetProperty("id", out var idp) ? idp.GetString() ?? string.Empty : string.Empty;
                            var content = c.TryGetProperty("content", out var cp) ? cp.GetString() ?? string.Empty : string.Empty;
                            decisions.Add(new
                            {
                                id,
                                action = "high",
                                redactedContent = content,
                                inShortBlock = "",
                                verdict = new { scope = "work", value = "high", by = "deterministic" },
                            });
                        }
                    }
                    await ReplyAsync(hostWriter, reqId, new { decisions }).ConfigureAwait(false);
                }
                else if (method == "attachments.process" && hasId)
                {
                    var name = reqParams.GetProperty("name").GetString() ?? string.Empty;
                    await ReplyAsync(hostWriter, reqId, new { name, keep = true, kind = "text", summary = "Processed attachment" }).ConfigureAwait(false);
                }
                else if (method == "wiki.read" && hasId)
                {
                    var rel = reqParams.GetProperty("path").GetString() ?? string.Empty;
                    var content = _wikiPages.TryGetValue(rel, out var c) ? c : string.Empty;
                    await ReplyAsync(hostWriter, reqId, new PluginPageRead(rel, content, WikiTextHelpers.ContentVersionHex(content))).ConfigureAwait(false);
                }
                else if (method == "wiki.search" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { results = Array.Empty<object>() }).ConfigureAwait(false);
                }
                else if (method == "wiki.graph" && hasId)
                {
                    var rel = reqParams.GetProperty("path").GetString() ?? string.Empty;
                    await ReplyAsync(hostWriter, reqId, new { path = rel, neighbors = Array.Empty<string>() }).ConfigureAwait(false);
                }
                else if (method == "wiki.readiness" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { pages = Array.Empty<object>() }).ConfigureAwait(false);
                }
                else if (method == "sources.status" && hasId)
                {
                    var pathOrId = reqParams.GetProperty("path").GetString() ?? string.Empty;
                    await ReplyAsync(hostWriter, reqId, new { path = pathOrId, accepted = AcceptedSourceIds.Contains(pathOrId), processed = false, searchable = false }).ConfigureAwait(false);
                }
                else if (method == "files.read" && hasId)
                {
                    var id = reqParams.GetProperty("id").GetString() ?? string.Empty;
                    var raw = _managedFiles.TryGetValue(id, out var txt) ? txt : "{}";
                    using var doc = CommentedJson.ParseDocument(raw);
                    await ReplyAsync(hostWriter, reqId, new { id, path = id, exists = _managedFiles.ContainsKey(id), text = raw, data = doc.RootElement.Clone() }).ConfigureAwait(false);
                }
                else if (method == "files.write" && hasId)
                {
                    var id = reqParams.GetProperty("id").GetString() ?? string.Empty;
                    _managedFiles.TryGetValue(id, out var prevText);
                    var nextData = reqParams.TryGetProperty("data", out var d) ? (object)d : new { };
                    var formatted = CommentedJson.StringifyCommentedJson(nextData, existingText: prevText);
                    _managedFiles[id] = formatted;
                    using var doc = CommentedJson.ParseDocument(formatted);
                    await ReplyAsync(hostWriter, reqId, new { id, path = id, text = formatted, data = doc.RootElement.Clone() }).ConfigureAwait(false);
                }
                else if (method == "changes.submit" && hasId)
                {
                    var changes = reqParams.GetProperty("changes").Deserialize<List<PluginChange>>() ?? new();
                    foreach (var ch in changes)
                    {
                        if (ch.Content is not null) _wikiPages[ch.Path] = ch.Content;
                    }
                    var res = changes.Select(c => new { path = c.Path, outcome = "written" }).ToList();
                    await ReplyAsync(hostWriter, reqId, new { results = res }).ConfigureAwait(false);
                }
                else if (method == "index.register" && hasId)
                {
                    await ReplyAsync(hostWriter, reqId, new { pagesWritten = 0 }).ConfigureAwait(false);
                }
                else if (method == "run.finish" && hasId)
                {
                    finishParams = reqParams.Clone();
                    await ReplyAsync(hostWriter, reqId, new { ok = true }).ConfigureAwait(false);
                    break;
                }
            }
        }

        await hostWriter.WriteLineAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            method = "shutdown",
            @params = new { }
        })).ConfigureAwait(false);
        await workerTask.ConfigureAwait(false);
        return finishParams;
    }

    private static async Task ReplyAsync(StreamWriter hostWriter, JsonElement reqId, object result)
    {
        var idVal = reqId.ValueKind == JsonValueKind.String ? (object?)reqId.GetString() : reqId.GetInt64();
        await hostWriter.WriteLineAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = idVal,
            result
        })).ConfigureAwait(false);
    }

    private static async Task<JsonElement> ReadNextAsync(StreamReader hostReader)
    {
        var line = await hostReader.ReadLineAsync().ConfigureAwait(false)
                   ?? throw new EndOfStreamException("Plugin closed stdout unexpectedly");
        using var doc = JsonDocument.Parse(line);
        return doc.RootElement.Clone();
    }
}
