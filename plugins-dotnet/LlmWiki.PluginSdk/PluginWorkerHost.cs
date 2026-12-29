using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;

namespace LlmWiki.PluginSdk;

/// <summary>
/// Bidirectional newline-delimited JSON-RPC 2.0 loop for C# plugins.
/// Keeps reading incoming messages (such as run.cancel and host service replies) while plugin work awaits.
/// </summary>
public sealed class PluginWorkerHost
{
    public const int ProtocolVersion = 1;

    private readonly ILlmWikiPlugin _plugin;
    private readonly TextReader _input;
    private readonly TextWriter _output;
    private readonly TextWriter _error;
    private readonly Lock _writeLock = new();
    private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> _pending = new();
    private readonly CancellationTokenSource _cancelCts = new();
    private readonly TaskCompletionSource _shutdownTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _nextId;
    private string _boundPluginId = string.Empty;
    private string _boundProjectPath = string.Empty;
    private Task? _activeRunTask;

    public PluginWorkerHost(
        ILlmWikiPlugin plugin,
        TextReader? input = null,
        TextWriter? output = null,
        TextWriter? error = null)
    {
        _plugin = plugin;
        _input = input ?? new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        _output = output ?? new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        _error = error ?? Console.Error;
    }

    public async Task<int> RunAsync()
    {
        var readerTask = Task.Run(ReadLoopAsync);
        await Task.WhenAny(readerTask, _shutdownTcs.Task).ConfigureAwait(false);
        if (_activeRunTask is not null)
        {
            try
            {
                await _activeRunTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch
            {
                // Run cancelled or timed out on shutdown.
            }
        }
        return 0;
    }

    private async Task ReadLoopAsync()
    {
        while (true)
        {
            var line = await _input.ReadLineAsync().ConfigureAwait(false);
            if (line is null)
            {
                _shutdownTcs.TrySetResult();
                break;
            }
            if (string.IsNullOrWhiteSpace(line)) continue;

            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement.Clone();
                HandleIncomingMessage(root);
            }
            catch (Exception ex)
            {
                _error.WriteLine($"[plugin-sdk] unreadable message: {ex.Message}");
            }
        }
    }

    private void HandleIncomingMessage(JsonElement root)
    {
        var hasMethod = root.TryGetProperty("method", out var methodProp) && methodProp.ValueKind == JsonValueKind.String;
        var hasId = root.TryGetProperty("id", out var idProp) && idProp.ValueKind != JsonValueKind.Null;

        if (!hasMethod && hasId)
        {
            var idKey = IdToKey(idProp);
            if (_pending.TryRemove(idKey, out var tcs))
            {
                if (root.TryGetProperty("error", out var errProp) && errProp.ValueKind == JsonValueKind.Object)
                {
                    var msg = errProp.TryGetProperty("message", out var mp) ? mp.GetString() : "Host RPC error";
                    tcs.TrySetException(new InvalidOperationException(msg ?? "Host RPC error"));
                }
                else if (root.TryGetProperty("result", out var resProp))
                {
                    tcs.TrySetResult(resProp.Clone());
                }
                else
                {
                    tcs.TrySetResult(default);
                }
            }
            return;
        }

        if (!hasMethod) return;
        var method = methodProp.GetString() ?? string.Empty;
        var paramElem = root.TryGetProperty("params", out var p) ? p.Clone() : JsonDocument.Parse("{}").RootElement.Clone();

        switch (method)
        {
            case "initialize":
                HandleInitialize(idProp, paramElem);
                break;
            case "health.check":
                _ = HandleHealthCheckAsync(idProp, paramElem);
                break;
            case "run.start":
                HandleRunStart(idProp, paramElem);
                break;
            case "run.cancel":
                _cancelCts.Cancel();
                break;
            case "shutdown":
                _shutdownTcs.TrySetResult();
                break;
            default:
                if (hasId)
                {
                    WriteLine(JsonSerializer.Serialize(new
                    {
                        jsonrpc = "2.0",
                        id = RawIdObject(idProp),
                        error = new { code = -32601, message = $"Unknown method \"{method}\"" }
                    }));
                }
                break;
        }
    }

    private void HandleInitialize(JsonElement idProp, JsonElement paramElem)
    {
        var proto = paramElem.TryGetProperty("protocolVersion", out var pv) && pv.TryGetInt32(out var v) ? v : 0;
        if (proto != ProtocolVersion)
        {
            WriteError(idProp, -32600, $"Protocol version mismatch: host sent {proto}, C# SDK expects {ProtocolVersion}");
            return;
        }
        _boundPluginId = paramElem.TryGetProperty("pluginId", out var pid) ? (pid.GetString() ?? string.Empty) : string.Empty;
        _boundProjectPath = paramElem.TryGetProperty("projectPath", out var pp) ? (pp.GetString() ?? string.Empty) : string.Empty;
        WriteResult(idProp, new { protocolVersion = ProtocolVersion, ready = true });
    }

    private async Task HandleHealthCheckAsync(JsonElement idProp, JsonElement paramElem)
    {
        try
        {
            var projectPath = paramElem.TryGetProperty("projectPath", out var pp) && pp.ValueKind == JsonValueKind.String
                ? (pp.GetString() ?? _boundProjectPath)
                : _boundProjectPath;
            var health = await _plugin.CheckHealthAsync(projectPath, _cancelCts.Token).ConfigureAwait(false);
            WriteResult(idProp, health);
        }
        catch (Exception ex)
        {
            WriteResult(idProp, new PluginHealthStatus(false, ex.Message));
        }
    }

    private void HandleRunStart(JsonElement idProp, JsonElement paramElem)
    {
        var runId = paramElem.TryGetProperty("runId", out var r) ? (r.GetString() ?? "run") : "run";
        var command = paramElem.TryGetProperty("command", out var c) ? (c.GetString() ?? "run") : "run";
        var dryRun = paramElem.TryGetProperty("dryRun", out var dr) && dr.ValueKind == JsonValueKind.True;
        var projectPath = paramElem.TryGetProperty("projectPath", out var pp) ? (pp.GetString() ?? _boundProjectPath) : _boundProjectPath;
        var config = paramElem.TryGetProperty("configuration", out var cfg) ? cfg.Clone() : JsonDocument.Parse("{}").RootElement.Clone();
        var input = paramElem.TryGetProperty("input", out var inp) ? inp.Clone() : JsonDocument.Parse("{}").RootElement.Clone();
        var prompts = ExtractStringMap(paramElem, "prompts");
        var credentials = ExtractStringMap(paramElem, "credentials");
        var trigger = paramElem.TryGetProperty("trigger", out var tr) && tr.ValueKind == JsonValueKind.String
            ? (tr.GetString() ?? string.Empty)
            : string.Empty;

        var context = new PluginRunContext(
            runId,
            _boundPluginId,
            command,
            dryRun,
            projectPath,
            config,
            prompts,
            credentials,
            input,
            new PluginRequestAsync(SendRequestAsync),
            SendNotification,
            trigger);

        WriteResult(idProp, new { accepted = true });

        _activeRunTask = Task.Run(async () =>
        {
            try
            {
                var output = await _plugin.ExecuteAsync(context, _cancelCts.Token).ConfigureAwait(false);
                if (_cancelCts.IsCancellationRequested) return;
                await SendRequestAsync(
                    "run.finish",
                    new
                    {
                        summary = output.Summary,
                        stats = output.Stats,
                        needsAttention = output.NeedsAttention
                    },
                    CancellationToken.None).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (_cancelCts.IsCancellationRequested)
            {
                // Cooperative stop acknowledged.
            }
            catch (PluginConfigurationException cfgEx)
            {
                try
                {
                    await SendRequestAsync(
                        "run.finish",
                        new
                        {
                            summary = "Waiting for setup",
                            needsAttention = cfgEx.Message
                        },
                        CancellationToken.None).ConfigureAwait(false);
                }
                catch
                {
                    _error.WriteLine($"[{_boundPluginId}] setup needed: {cfgEx.Message}");
                }
            }
            catch (Exception ex)
            {
                try
                {
                    await SendRequestAsync(
                        "run.finish",
                        new
                        {
                            summary = "Run failed",
                            error = ex.Message
                        },
                        CancellationToken.None).ConfigureAwait(false);
                }
                catch
                {
                    _error.WriteLine($"[{_boundPluginId}] error: {ex.Message}");
                    Environment.ExitCode = 1;
                    _shutdownTcs.TrySetResult();
                }
            }
        });
    }

    private async Task<JsonElement> SendRequestAsync(string method, object? parameters, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var id = $"cs:{Interlocked.Increment(ref _nextId)}";
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;

        using var reg = ct.Register(() =>
        {
            if (_pending.TryRemove(id, out var removed))
            {
                removed.TrySetCanceled(ct);
            }
        });

        WriteLine(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id,
            method,
            @params = parameters ?? new { }
        }, PluginJson.Options));

        return await tcs.Task.ConfigureAwait(false);
    }

    private void SendNotification(string method, object? parameters)
    {
        WriteLine(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            method,
            @params = parameters ?? new { }
        }, PluginJson.Options));
    }

    private void WriteResult(JsonElement idProp, object result)
    {
        WriteLine(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = RawIdObject(idProp),
            result
        }));
    }

    private void WriteError(JsonElement idProp, int code, string message)
    {
        WriteLine(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = RawIdObject(idProp),
            error = new { code, message }
        }));
    }

    private void WriteLine(string jsonLine)
    {
        lock (_writeLock)
        {
            _output.WriteLine(jsonLine);
            _output.Flush();
        }
    }

    private static string IdToKey(JsonElement idProp) =>
        idProp.ValueKind == JsonValueKind.Number ? idProp.GetRawText() : (idProp.GetString() ?? string.Empty);

    private static object? RawIdObject(JsonElement idProp) =>
        idProp.ValueKind switch
        {
            JsonValueKind.Number when idProp.TryGetInt64(out var n) => n,
            JsonValueKind.String => idProp.GetString(),
            _ => null
        };

    private static Dictionary<string, string> ExtractStringMap(JsonElement parent, string key)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        if (parent.ValueKind == JsonValueKind.Object &&
            parent.TryGetProperty(key, out var sub) &&
            sub.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in sub.EnumerateObject())
            {
                if (prop.Value.ValueKind == JsonValueKind.String)
                {
                    map[prop.Name] = prop.Value.GetString() ?? string.Empty;
                }
            }
        }
        return map;
    }
}
