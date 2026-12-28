using System.Text.Json;
using System.Text.RegularExpressions;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public sealed partial class OutlookPeoplePlugin : ILlmWikiPlugin
{
    private readonly IPeopleDirectoryReader _reader;

    public OutlookPeoplePlugin(IPeopleDirectoryReader? reader = null)
    {
        _reader = reader ?? new OutlookComPeopleReader();
    }

    public Task<PluginHealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken) =>
        Task.FromResult(_reader.CheckHealth());

    [GeneratedRegex(@"^#\s+([^\n]+)", RegexOptions.Multiline)]
    private static partial Regex HeadingTitleRegex();

    public async Task<PluginCommandOutput> ExecuteAsync(
        PluginRunContext context,
        CancellationToken cancellationToken)
    {
        var common = ConnectorHelpers.ReadCommonConnectorConfig(context, "photoFolder", "sourceFolder");
        var photoFolder = common.SourceFolder;
        var updatePersonPages = context.GetConfigBool("updatePersonPages", true);

        var aliasSlugByMention = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var ignoredMentions = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            var rulesData = (await context.Files.ReadAsync("people-rules", cancellationToken).ConfigureAwait(false)).Data;
            var rulesArr = rulesData.ValueKind == JsonValueKind.Object &&
                           rulesData.TryGetProperty("rules", out var ra) &&
                           ra.ValueKind == JsonValueKind.Array
                ? ra
                : rulesData.ValueKind == JsonValueKind.Array
                    ? rulesData
                    : default;
            if (rulesArr.ValueKind == JsonValueKind.Array)
            {
                foreach (var rule in rulesArr.EnumerateArray())
                {
                    if (rule.ValueKind != JsonValueKind.Object) continue;
                    if (rule.TryGetProperty("scopePage", out var sp) &&
                        sp.ValueKind == JsonValueKind.String &&
                        !string.IsNullOrWhiteSpace(sp.GetString()))
                    {
                        continue;
                    }
                    var mention = rule.TryGetProperty("mention", out var mp) && mp.ValueKind == JsonValueKind.String
                        ? mp.GetString()?.Trim()
                        : null;
                    if (string.IsNullOrEmpty(mention)) continue;
                    var kind = rule.TryGetProperty("kind", out var kp) && kp.ValueKind == JsonValueKind.String
                        ? kp.GetString()
                        : "alias";
                    if (string.Equals(kind, "ignore", StringComparison.OrdinalIgnoreCase))
                    {
                        ignoredMentions.Add(mention);
                    }
                    else if (string.Equals(kind, "alias", StringComparison.OrdinalIgnoreCase))
                    {
                        var targetSlug = rule.TryGetProperty("targetSlug", out var tp) && tp.ValueKind == JsonValueKind.String
                            ? tp.GetString()?.Trim()
                            : null;
                        if (!string.IsNullOrEmpty(targetSlug))
                        {
                            aliasSlugByMention[mention] = targetSlug;
                        }
                    }
                }
            }
        }
        catch
        {
            // Optional people-rules file not set or unavailable in older host.
        }

        var allPages = await context.Wiki.ListAsync(cancellationToken).ConfigureAwait(false);
        var personPageBySlug = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var queries = new List<string>();

        foreach (var pagePath in allPages)
        {
            if (!pagePath.StartsWith("wiki/people/", StringComparison.OrdinalIgnoreCase) ||
                !pagePath.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var fileName = Path.GetFileNameWithoutExtension(pagePath);
            personPageBySlug[fileName] = pagePath;

            var page = await context.Wiki.ReadAsync(pagePath, cancellationToken).ConfigureAwait(false);
            var h1 = HeadingTitleRegex().Match(page.Content);
            queries.Add(h1.Success ? h1.Groups[1].Value.Trim() : fileName.Replace('-', ' '));
        }

        foreach (var kv in aliasSlugByMention)
        {
            if (personPageBySlug.ContainsKey(kv.Value))
            {
                queries.Add(kv.Key);
            }
        }

        var extraQueries = ConnectorHelpers.SplitCsvList(context.GetConfigString("additionalPeople", ""));
        queries.AddRange(extraQueries);

        var resolvedRaw = ExtractFixturePeopleIfProvided(context.Input, photoFolder)
                          ?? (queries.Count > 0
                              ? _reader.ResolvePeople(queries, photoFolder, cancellationToken)
                              : Array.Empty<OutlookPersonRecord>());
        var resolved = resolvedRaw
            .Where(p => !ignoredMentions.Contains(p.DisplayName.Trim()))
            .ToList();

        var withPhotos = resolved.Count(p => p.PhotoBytes is { Length: > 0 });
        if (context.DryRun)
        {
            return new PluginCommandOutput(
                Summary: $"Preview: resolved {resolved.Count} Outlook directory profile(s) ({withPhotos} with photo)",
                Stats: new Dictionary<string, double>
                {
                    ["profiles"] = resolved.Count,
                    ["photosFound"] = withPhotos
                });
        }

        var knownSlugs = new HashSet<string>(personPageBySlug.Keys, StringComparer.OrdinalIgnoreCase);
        var photosWritten = 0;
        var pagesChanged = 0;

        if (updatePersonPages && resolved.Count > 0)
        {
            var changes = new List<PluginChange>();
            foreach (var person in resolved)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var slug = aliasSlugByMention.TryGetValue(person.DisplayName.Trim(), out var mappedSlug)
                    ? mappedSlug
                    : WikiTextHelpers.Slugify(person.DisplayName);
                if (!personPageBySlug.TryGetValue(slug, out var targetPath))
                {
                    continue;
                }

                string? mediaMarkdownPath = null;
                if (person.PhotoBytes is { Length: > 0 })
                {
                    var ext = person.PhotoExt.StartsWith('.') ? person.PhotoExt : ".jpg";
                    var mediaRel = $"people/{slug}{ext}";
                    var media = await context.Wiki.WriteMediaAsync(mediaRel, person.PhotoBytes, cancellationToken)
                        .ConfigureAwait(false);
                    if (media.Written) photosWritten++;
                    mediaMarkdownPath = $"../media/{mediaRel}";
                }

                var cardBody = BuildProfileCard(person, knownSlugs, mediaMarkdownPath);
                var existing = await context.Wiki.ReadAsync(targetPath, cancellationToken).ConfigureAwait(false);
                var updated = WikiTextHelpers.UpsertHeaderOwnedSection(
                    existing.Content,
                    "outlook-people",
                    "profile",
                    cardBody);

                if (!string.Equals(updated, existing.Content, StringComparison.Ordinal))
                {
                    changes.Add(new PluginChange(
                        Path: targetPath,
                        Action: "write",
                        Mode: "apply",
                        Content: updated,
                        BaseVersion: existing.Version,
                        Reason: $"Updated Outlook directory profile for {person.DisplayName}"));
                }
            }

            if (changes.Count > 0)
            {
                await context.Changes.SubmitAsync(changes, "apply", cancellationToken).ConfigureAwait(false);
                pagesChanged = changes.Count;
            }
        }

        var accepted = 0;
        if (resolved.Count > 0)
        {
            var lines = new List<string>
            {
                "---",
                "type: directory",
                "connector: outlook",
                "title: \"Outlook People Directory\"",
                $"data_class: {common.DataClass}",
                "tags: [outlook, directory, people]",
                "---",
                "",
                "# Outlook People Directory",
                ""
            };
            foreach (var p in resolved)
            {
                var slug = WikiTextHelpers.Slugify(p.DisplayName);
                var parts = new[] { p.JobTitle, p.Department, p.OfficeLocation, string.IsNullOrEmpty(p.Email) ? null : $"<{p.Email}>" }
                    .Where(x => !string.IsNullOrWhiteSpace(x));
                lines.Add($"- [[people/{slug}|{p.DisplayName}]] — {string.Join(" · ", parts)}");
            }
            lines.Add(string.Empty);

            var batchRes = await context.Sources.SubmitAsync(
                new PluginSourceBatchRequest(
                    Records: new[]
                    {
                        new PluginSourceRecord(
                            Id: "outlook-people:directory",
                            Title: "Outlook People Directory",
                            Content: string.Join("\n", lines),
                            RelativePath: "outlook/outlook-people-directory.md",
                            DataClass: common.DataClass,
                            Tags: new[] { "outlook", "directory" },
                            People: resolved.Select(r => r.DisplayName).ToList())
                    },
                    Checkpoint: $"outlook-people:{resolved.Count}",
                    ListingMode: "full",
                    CompleteListing: true),
                cancellationToken).ConfigureAwait(false);
            accepted = ConnectorHelpers.ParseSourceSubmitCounts(batchRes).Accepted;
        }

        await context.State.WriteAsync(
            new
            {
                profilesResolved = resolved.Count,
                photosWritten,
                syncedAt = DateTimeOffset.UtcNow.ToString("O")
            },
            cancellationToken).ConfigureAwait(false);

        var photoSuffix = photosWritten > 0 ? $", {photosWritten} photo(s) saved" : string.Empty;
        return new PluginCommandOutput(
            Summary: resolved.Count == 0
                ? "No matching Outlook directory profiles found"
                : $"Synced {resolved.Count} Outlook profile(s): {pagesChanged} person page(s) updated{photoSuffix}",
            Stats: new Dictionary<string, double>
            {
                ["profiles"] = resolved.Count,
                ["sourcesAccepted"] = accepted,
                ["pagesChanged"] = pagesChanged,
                ["photosWritten"] = photosWritten
            });
    }

    private static string BuildProfileCard(
        OutlookPersonRecord person,
        IReadOnlySet<string> knownSlugs,
        string? mediaMarkdownPath)
    {
        var details = new List<string>();
        if (!string.IsNullOrWhiteSpace(person.JobTitle)) details.Add(person.JobTitle);
        if (!string.IsNullOrWhiteSpace(person.Department)) details.Add(person.Department);
        if (!string.IsNullOrWhiteSpace(person.OfficeLocation)) details.Add(person.OfficeLocation);
        if (!string.IsNullOrWhiteSpace(person.Email)) details.Add($"<{person.Email}>");
        if (!string.IsNullOrWhiteSpace(person.ManagerName))
        {
            details.Add($"reports to {FormatPersonLink(person.ManagerName, knownSlugs)}");
        }
        if (person.DirectReports is { Count: > 0 })
        {
            var reports = person.DirectReports.Select(r => FormatPersonLink(r, knownSlugs));
            details.Add($"team: {string.Join(", ", reports)}");
        }

        var line = details.Count > 0
            ? $"**Directory:** {string.Join(" · ", details)}"
            : $"**Directory:** {person.DisplayName}";

        return !string.IsNullOrEmpty(mediaMarkdownPath)
            ? $"![Photo of {person.DisplayName}]({mediaMarkdownPath})\n\n{line}"
            : line;
    }

    private static string FormatPersonLink(string name, IReadOnlySet<string> knownSlugs)
    {
        var slug = WikiTextHelpers.Slugify(name);
        return knownSlugs.Contains(slug) ? $"[[people/{slug}|{name}]]" : name;
    }

    private static IReadOnlyList<OutlookPersonRecord>? ExtractFixturePeopleIfProvided(
        JsonElement input,
        string? photoFolder)
    {
        if (input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("fixturePeople", out var arr) ||
            arr.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var list = new List<OutlookPersonRecord>();
        foreach (var el in arr.EnumerateArray())
        {
            if (el.ValueKind != JsonValueKind.Object) continue;
            var name = el.TryGetProperty("displayName", out var dn) && dn.ValueKind == JsonValueKind.String
                ? OutlookComPeopleReader.NormalizeDisplayName(dn.GetString()!)
                : "Unknown Person";
            var email = el.TryGetProperty("email", out var em) && em.ValueKind == JsonValueKind.String
                ? em.GetString()!
                : string.Empty;
            var title = el.TryGetProperty("jobTitle", out var jt) && jt.ValueKind == JsonValueKind.String ? jt.GetString() : null;
            var dept = el.TryGetProperty("department", out var dp) && dp.ValueKind == JsonValueKind.String ? dp.GetString() : null;
            var office = el.TryGetProperty("officeLocation", out var of) && of.ValueKind == JsonValueKind.String ? of.GetString() : null;
            var mgr = el.TryGetProperty("managerName", out var mn) && mn.ValueKind == JsonValueKind.String ? mn.GetString() : null;

            byte[]? photoBytes = null;
            var photoExt = ".jpg";
            if (el.TryGetProperty("photoBase64", out var pb) && pb.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(pb.GetString()))
            {
                photoBytes = Convert.FromBase64String(pb.GetString()!);
                if (el.TryGetProperty("photoExt", out var pe) && pe.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(pe.GetString()))
                {
                    photoExt = pe.GetString()!;
                }
            }
            else
            {
                var fromFolder = OutlookComPeopleReader.LoadPhotoFromFolder(photoFolder, name, email);
                if (fromFolder is not null)
                {
                    photoBytes = fromFolder.Value.Bytes;
                    photoExt = fromFolder.Value.Ext;
                }
            }

            list.Add(new OutlookPersonRecord(
                DisplayName: name,
                Email: email,
                JobTitle: title,
                Department: dept,
                OfficeLocation: office,
                ManagerName: mgr,
                PhotoBytes: photoBytes,
                PhotoExt: photoExt));
        }

        return list;
    }
}
