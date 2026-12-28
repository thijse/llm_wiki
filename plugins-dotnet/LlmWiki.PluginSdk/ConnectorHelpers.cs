using System.Text.Json;

namespace LlmWiki.PluginSdk;

/// <summary>
/// Connector helpers matching the free functions of the same name in src/plugin-sdk/index.ts
/// (readCommonConnectorConfig, readConfiguredFolders, submitConnectorBatch, ...).
/// </summary>
public static class ConnectorHelpers
{
    private static readonly string[] DefaultSourceFolderKeys = { "sourceFolder", "exportFolder", "reposRoot" };

    private static readonly string[] DefaultFolderListKeys =
        { "folders", "reposFolders", "sourceFolders", "reposRoot", "exportFolder", "sourceFolder" };

    public static CommonConnectorConfig ReadCommonConnectorConfig(PluginRunContext context, params string[] folderKeys)
    {
        var keys = folderKeys.Length > 0 ? folderKeys : DefaultSourceFolderKeys;
        var folder = string.Empty;
        foreach (var k in keys)
        {
            var v = context.GetConfigString(k).Trim();
            if (!string.IsNullOrEmpty(v))
            {
                folder = v;
                break;
            }
        }

        var dataClass = context.GetConfigString("dataClass", "internal");
        if (dataClass is not ("public" or "restricted")) dataClass = "internal";

        var role = context.GetConfigString("modelRole", "light");
        if (role is not ("medium" or "heavy" or "vision")) role = "light";

        return new CommonConnectorConfig(
            DataClass: dataClass,
            LookbackDays: Math.Clamp(context.GetConfigInt("lookbackDays", 30), 1, 3650),
            ConfirmLargeDelete: context.GetConfigBool("confirmLargeDelete", false),
            UseAiTriage: context.GetConfigBool("useAiTriage", false),
            ModelRole: role,
            SourceFolder: folder);
    }

    public static IReadOnlyList<PluginFolderEntry> NormalizeFolderEntries(JsonElement raw)
    {
        var result = new List<PluginFolderEntry>();
        var seen = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        AddEntries(raw, result, seen);
        return result;
    }

    public static IReadOnlyList<PluginFolderEntry> ReadConfiguredFolders(PluginRunContext context, params string[] folderKeys)
    {
        var keys = folderKeys.Length > 0 ? folderKeys : DefaultFolderListKeys;
        var result = new List<PluginFolderEntry>();
        var seen = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        if (context.Config.ValueKind != JsonValueKind.Object) return result;
        foreach (var key in keys)
        {
            if (context.Config.TryGetProperty(key, out var prop))
            {
                AddEntries(prop, result, seen);
            }
        }
        return result;
    }

    public static IReadOnlyList<PluginFolderEntry> RequireConfiguredFolders(
        PluginRunContext context,
        string pluginDisplayName,
        params string[] folderKeys)
    {
        var folders = ReadConfiguredFolders(context, folderKeys);
        if (folders.Count == 0)
        {
            throw new PluginConfigurationException(
                $"Add at least one folder in Settings, Activity, {pluginDisplayName} first.");
        }
        return folders;
    }

    public static string RequireConfiguredFolder(
        PluginRunContext context,
        string pluginDisplayName,
        params string[] folderKeys)
    {
        var folder = ReadCommonConnectorConfig(context, folderKeys).SourceFolder;
        if (string.IsNullOrEmpty(folder))
        {
            throw new PluginConfigurationException(
                $"Choose a folder in Settings, Activity, {pluginDisplayName} first.");
        }
        return folder;
    }

    private static readonly HashSet<string> DefaultSkipDirs =
        new(StringComparer.OrdinalIgnoreCase) { "node_modules", "target", "dist", "build", "__pycache__" };

    public static async Task<IReadOnlyList<string>> DiscoverFoldersMatchingAsync(
        IReadOnlyList<PluginFolderEntry> folders,
        Func<string, Task<bool>> predicate,
        int maxDepth = 8,
        bool stopAtMatch = true)
    {
        maxDepth = Math.Max(1, maxDepth);
        var found = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        async Task WalkAsync(string dir, int depth, bool recursive)
        {
            if (await predicate(dir).ConfigureAwait(false))
            {
                found.TryAdd(Path.GetFullPath(dir), dir);
                if (stopAtMatch) return;
            }
            if ((!recursive && depth >= 1) || depth >= maxDepth) return;

            IEnumerable<string> children;
            try
            {
                children = Directory.EnumerateDirectories(dir);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return;
            }
            foreach (var child in children)
            {
                var name = Path.GetFileName(child);
                if (name.StartsWith('.') || DefaultSkipDirs.Contains(name)) continue;
                await WalkAsync(child, depth + 1, recursive).ConfigureAwait(false);
            }
        }

        foreach (var folder in folders)
        {
            await WalkAsync(folder.Path, 0, folder.IncludeSubdirs).ConfigureAwait(false);
        }
        return found.Values.ToList();
    }

    public static IReadOnlyList<string> SplitCsvList(string? value, string fallback = "") =>
        (value ?? fallback).Split(new[] { ',', '\n', '\r' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    public static (int Accepted, int Unchanged, int Held) ParseSourceSubmitCounts(PluginSourceBatchResult result) =>
        (
            result.Receipts.Count(r => r.Status is "accepted" or "waiting-for-project"),
            result.Receipts.Count(r => r.Status == "unchanged"),
            result.HeldDeletions?.Count ?? 0
        );

    public static async Task<PluginCommandOutput> SubmitConnectorBatchAsync(
        PluginRunContext context,
        IReadOnlyList<PluginSourceRecord> records,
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
        if (context.DryRun)
        {
            return new PluginCommandOutput(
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
            context.Progress($"Submitting {records.Count} {itemLabel} source record(s)", 1, 1);
            var batchResult = await context.Sources.SubmitAsync(
                new PluginSourceBatchRequest(
                    Records: records,
                    Checkpoint: checkpoint,
                    ListingMode: listingMode,
                    CompleteListing: completeListing,
                    ConfirmLargeDelete: confirmLargeDelete),
                ct).ConfigureAwait(false);
            (accepted, unchanged, held) = ParseSourceSubmitCounts(batchResult);
        }

        if (nextState is not null)
        {
            await context.State.WriteAsync(nextState, ct).ConfigureAwait(false);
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

        return new PluginCommandOutput(summary, stats, needsAttention);
    }

    private static void AddEntries(JsonElement raw, List<PluginFolderEntry> result, Dictionary<string, int> seen)
    {
        if (raw.ValueKind == JsonValueKind.String)
        {
            AddEntry(raw.GetString(), false, result, seen);
            return;
        }
        if (raw.ValueKind != JsonValueKind.Array) return;
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String)
            {
                AddEntry(item.GetString(), false, result, seen);
            }
            else if (item.ValueKind == JsonValueKind.Object &&
                     item.TryGetProperty("path", out var pathProp) &&
                     pathProp.ValueKind == JsonValueKind.String)
            {
                var includeSubdirs = item.TryGetProperty("includeSubdirs", out var sub) && sub.ValueKind == JsonValueKind.True;
                AddEntry(pathProp.GetString(), includeSubdirs, result, seen);
            }
        }
    }

    private static void AddEntry(string? rawPath, bool includeSubdirs, List<PluginFolderEntry> result, Dictionary<string, int> seen)
    {
        if (string.IsNullOrWhiteSpace(rawPath)) return;
        var trimmed = rawPath.Trim();
        var key = trimmed.Replace('\\', '/').TrimEnd('/');
        if (seen.TryGetValue(key, out var idx))
        {
            if (includeSubdirs && !result[idx].IncludeSubdirs)
            {
                result[idx] = result[idx] with { IncludeSubdirs = true };
            }
            return;
        }
        seen[key] = result.Count;
        result.Add(new PluginFolderEntry(trimmed, includeSubdirs));
    }
}
