using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace LlmWiki.PluginSdk;

/// <summary>
/// In-memory fake host for testing any C# plugin end-to-end over the real JSON-RPC 2.0 wire protocol.
/// </summary>
public sealed class FakePluginHost
{
    private readonly List<SourceBatchRequestDto> _submittedBatches = new();
    private Dictionary<string, JsonElement> _state = new();

    public IReadOnlyList<SourceBatchRequestDto> SubmittedBatches => _submittedBatches;
    public IReadOnlyDictionary<string, JsonElement> SavedState => _state;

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
                    var batch = reqParams.Deserialize<SourceBatchRequestDto>();
                    if (batch is not null) _submittedBatches.Add(batch);
                    var receipts = (batch?.Records ?? Array.Empty<SourceRecordDto>())
                        .Select(r => new SourceReceiptDto(r.Id, r.RelativePath ?? r.Id, "accepted"))
                        .ToList();
                    await ReplyAsync(hostWriter, reqId, new SourceBatchResultDto(receipts, batch?.Checkpoint)).ConfigureAwait(false);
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
