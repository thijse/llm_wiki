using System.Text.Json;
using System.Text.Json.Serialization;

namespace LlmWiki.PluginSdk;

// Type names mirror the TypeScript SDK in src/plugin-sdk/index.ts; src/plugin-sdk/sdk-parity.test.ts checks them.

public sealed class PluginConfigurationException(string message) : Exception(message);

public static class PluginJson
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}

public sealed record PluginFolderEntry(
    string Path,
    bool IncludeSubdirs);

public sealed record CommonConnectorConfig(
    string DataClass,
    int LookbackDays,
    bool ConfirmLargeDelete,
    bool UseAiTriage,
    string ModelRole,
    string SourceFolder);

public sealed record PluginHealthStatus(
    [property: JsonPropertyName("healthy")] bool Healthy,
    [property: JsonPropertyName("reason")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Reason = null);

public sealed record PluginPageRead(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("content")] string Content,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("recentChanges")] IReadOnlyList<PluginRecentChange>? RecentChanges = null);

/// <summary>A recent change to a page by another author. Don't undo it without new evidence.</summary>
public sealed record PluginRecentChange(
    [property: JsonPropertyName("time")] string Time,
    [property: JsonPropertyName("author")] string Author,
    [property: JsonPropertyName("action")] string Action,
    [property: JsonPropertyName("reason")] string? Reason = null,
    [property: JsonPropertyName("activity")] string? Activity = null);

public sealed record PluginIndexEntry(
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("description")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Description = null,
    [property: JsonPropertyName("priority")] int Priority = 0);

public sealed record PluginMediaWriteResult(
    string Path,
    bool Written,
    bool Unchanged = false,
    bool DryRun = false);

public sealed record PluginModelResult(
    string Text,
    string Role,
    string Provider,
    string Model);

public sealed record PluginSourceRecord(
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

public sealed record PluginSourceBatchRequest(
    [property: JsonPropertyName("records")] IReadOnlyList<PluginSourceRecord> Records,
    [property: JsonPropertyName("checkpoint")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Checkpoint = null,
    [property: JsonPropertyName("listingMode")] string ListingMode = "cursor",
    [property: JsonPropertyName("completeListing")] bool CompleteListing = false,
    [property: JsonPropertyName("deletedIds")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? DeletedIds = null,
    [property: JsonPropertyName("confirmLargeDelete")] bool ConfirmLargeDelete = false,
    [property: JsonPropertyName("presentIds")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? PresentIds = null);

public sealed record PluginSourceReceipt(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("reason")] string? Reason = null);

public sealed record PluginSourceBatchResult(
    [property: JsonPropertyName("receipts")] IReadOnlyList<PluginSourceReceipt> Receipts,
    [property: JsonPropertyName("checkpoint")] string? Checkpoint = null,
    [property: JsonPropertyName("deletedPaths")] IReadOnlyList<string>? DeletedPaths = null,
    [property: JsonPropertyName("heldDeletions")] IReadOnlyList<string>? HeldDeletions = null,
    [property: JsonPropertyName("warnings")] IReadOnlyList<string>? Warnings = null);

public sealed record PluginChange(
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

public sealed record PluginChangeReceipt(
    string Path,
    string Outcome,
    string? ReviewId = null,
    string? Note = null);

public sealed record PluginTriageCandidate(
    string Id,
    string Title,
    string Content,
    string? TriageText = null,
    string? Date = null,
    string? RelativePath = null,
    string? DataClass = null,
    IReadOnlyList<string>? Tags = null,
    IReadOnlyList<string>? People = null,
    IReadOnlyList<string>? Projects = null,
    IReadOnlyDictionary<string, string>? Headers = null,
    int? RecipientCount = null,
    int? MessageCount = null,
    int? AttachmentCount = null,
    IReadOnlyList<string>? AttachmentNames = null,
    string? Group = null,
    IReadOnlyList<string>? Facts = null,
    string? DigestLine = null);

public sealed record PluginTriageVerdict(
    string Scope,
    string Value,
    string By,
    string? Knowledge = null,
    string? Reason = null,
    string? Category = null,
    bool? MassMail = null,
    bool? Doubt = null,
    IReadOnlyList<string>? People = null,
    IReadOnlyList<PluginTriageAttachmentNote>? AttachmentNotes = null);

/// <summary>The model's view of one attachment: whether it is worth keeping, and what it is about.</summary>
public sealed record PluginTriageAttachmentNote(string Name, bool Keep, string? Gist = null);

/// <summary>
/// Options for <c>context.Sources.TriageAsync</c>. <c>PromptId</c> names one of the plugin's prompts;
/// <c>Mode</c> is "value" or "scope-only"; <c>OnModelFailure</c> is "keep" or "leave-out".
/// </summary>
public sealed record PluginTriageRequest(
    IReadOnlyList<PluginTriageCandidate> Candidates,
    bool UseAi = false,
    string? PromptId = null,
    string? Instructions = null,
    string? Mode = null,
    string? Role = null,
    string? OnModelFailure = null);

public sealed record PluginTriageDecision(
    string Id,
    string Action,
    string RedactedContent,
    PluginTriageVerdict Verdict,
    string? InShortBlock = null);

public sealed record PluginStagingItem(
    string Id,
    JsonElement Data,
    int? MessageCount = null,
    int? AttachmentCount = null,
    string? LatestIso = null);

public sealed record PluginAttachmentResult(
    string Name,
    bool Keep,
    string Kind,
    string? Summary = null,
    string? Reason = null);

public sealed record PluginManagedFile(
    string Id,
    string Path,
    bool Exists,
    string Text,
    JsonElement Data);

public sealed record PluginCommandOutput(
    string? Summary = null,
    IReadOnlyDictionary<string, double>? Stats = null,
    string? NeedsAttention = null);

public interface ILlmWikiPlugin
{
    Task<PluginHealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken);
    Task<PluginCommandOutput> ExecuteAsync(PluginRunContext context, CancellationToken cancellationToken);
}
