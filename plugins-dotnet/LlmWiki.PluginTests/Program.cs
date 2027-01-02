using System.Text.Json;
using LlmWiki.Mail;
using LlmWiki.OutlookConnector;
using LlmWiki.PluginSdk;

static void AssertEqual<T>(T actual, T expected, string label)
{
    if (!EqualityComparer<T>.Default.Equals(actual, expected))
    {
        throw new InvalidOperationException($"FAIL [{label}]: expected '{expected}', got '{actual}'");
    }
}

static void AssertTrue(bool condition, string label)
{
    if (!condition)
    {
        throw new InvalidOperationException($"FAIL [{label}]");
    }
}

var repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
var casesPath = Path.Combine(repoRoot, "src", "plugin-sdk", "shared-sdk-cases.json");
using var casesDoc = JsonDocument.Parse(await File.ReadAllTextAsync(casesPath));

// 1. Verify cross-language SDK parity against src/plugin-sdk/shared-sdk-cases.json.
foreach (var item in casesDoc.RootElement.GetProperty("slugify").EnumerateArray())
{
    var input = item.GetProperty("input").GetString()!;
    var expected = item.GetProperty("expected").GetString()!;
    AssertEqual(WikiTextHelpers.Slugify(input), expected, $"Slugify({input})");
}

foreach (var item in casesDoc.RootElement.GetProperty("versionHex").EnumerateArray())
{
    var input = item.GetProperty("input").GetString()!;
    var expected = item.GetProperty("expected").GetString()!;
    AssertEqual(WikiTextHelpers.ContentVersionHex(input), expected, "ContentVersionHex");
}

foreach (var item in casesDoc.RootElement.GetProperty("upsertOwnedSection").EnumerateArray())
{
    var existing = item.GetProperty("existing").ValueKind == JsonValueKind.Null
        ? null
        : item.GetProperty("existing").GetString();
    var pluginId = item.GetProperty("pluginId").GetString()!;
    var sectionName = item.GetProperty("sectionName").GetString()!;
    var body = item.GetProperty("body").GetString()!;
    var header = item.GetProperty("header").GetString()!;
    var expected = item.GetProperty("expected").GetString()!;
    var actual = WikiTextHelpers.UpsertOwnedSection(existing, pluginId, sectionName, body, header);
    AssertEqual(actual, expected, $"UpsertOwnedSection({pluginId}:{sectionName})");
}

foreach (var item in casesDoc.RootElement.GetProperty("commentedJson").EnumerateArray())
{
    var input = item.GetProperty("input").GetString()!;
    var expectedUrl = item.GetProperty("expectedUrl").GetString()!;
    var expectedCount = item.GetProperty("expectedItemsCount").GetInt32();
    var expectedHeader = item.GetProperty("expectedHeader").GetString()!;
    using var doc = CommentedJson.ParseDocument(input);
    AssertEqual(doc.RootElement.GetProperty("url").GetString(), expectedUrl, "CommentedJson.url");
    AssertEqual(doc.RootElement.GetProperty("items").GetArrayLength(), expectedCount, "CommentedJson.items");
    var extracted = CommentedJson.ExtractJsonComments(input);
    AssertEqual(extracted.Header, expectedHeader, "CommentedJson.header");
    var roundTrip = CommentedJson.StringifyCommentedJson(new { url = expectedUrl, items = new[] { "one", "two" } }, existingText: input);
    AssertTrue(roundTrip.StartsWith(expectedHeader + "\n{", StringComparison.Ordinal), "CommentedJson.roundTripHeader");
    AssertTrue(roundTrip.Contains("  // Keep URL slashes intact\n  \"url\":", StringComparison.Ordinal), "CommentedJson.roundTripPropComment");
}

foreach (var item in casesDoc.RootElement.GetProperty("upsertHeaderOwnedSection").EnumerateArray())
{
    var existing = item.GetProperty("existing").ValueKind == JsonValueKind.Null
        ? null
        : item.GetProperty("existing").GetString();
    var pluginId = item.GetProperty("pluginId").GetString()!;
    var sectionName = item.GetProperty("sectionName").GetString()!;
    var body = item.GetProperty("body").GetString()!;
    var header = item.GetProperty("header").GetString()!;
    var expected = item.GetProperty("expected").GetString()!;
    var actual = WikiTextHelpers.UpsertHeaderOwnedSection(existing, pluginId, sectionName, body, header);
    AssertEqual(actual, expected, $"UpsertHeaderOwnedSection({pluginId}:{sectionName})");
}

foreach (var item in casesDoc.RootElement.GetProperty("stripOwnedSectionMarkers").EnumerateArray())
{
    var input = item.GetProperty("input").GetString()!;
    var expected = item.GetProperty("expected").GetString()!;
    AssertEqual(WikiTextHelpers.StripOwnedSectionMarkers(input), expected, "StripOwnedSectionMarkers");
}
Console.WriteLine("ok  shared cross-SDK JSON test cases");

// 2. Verify MailCleaner strips reply chains and prefixes.
AssertEqual(MailCleaner.NormalizeSubject("Re: FW: Q4 Architecture Plan"), "Q4 Architecture Plan", "NormalizeSubject");
var dirtyBody = "Agreed on the timeline.\r\n\r\n-----Original Message-----\r\nFrom: Someone\r\nOld quoted text";
AssertEqual(MailCleaner.CleanBody(dirtyBody), "Agreed on the timeline.", "CleanBody");
Console.WriteLine("ok  MailCleaner subject and reply stripping");

// 3. Verify MailGrouping monthly conversation buckets, noise filtering, weekly digests, and deterministic output.
var sampleMessages = new List<MailMessageItem>
{
    new(
        EntryId: "m1",
        InternetMessageId: "<msg1@example.org>",
        ConversationId: "conv-arch",
        Subject: "Architecture Review",
        SenderName: "Jan Jansen",
        SenderEmail: "jan@example.org",
        Recipients: new[] { "Sara Lind" },
        ReceivedUtc: DateTimeOffset.Parse("2026-10-28T09:00:00Z"),
        FolderName: "Inbox",
        BodyText: "Initial October proposal."),
    new(
        EntryId: "m2",
        InternetMessageId: "<msg2@example.org>",
        ConversationId: "conv-arch",
        Subject: "Re: Architecture Review",
        SenderName: "Sara Lind",
        SenderEmail: "sara@example.org",
        Recipients: new[] { "Jan Jansen" },
        ReceivedUtc: DateTimeOffset.Parse("2026-11-02T14:30:00Z"),
        FolderName: "Inbox",
        BodyText: "November follow-up notes.\n\nOn 2026-10-28 Jan wrote:\n> Initial October proposal."),
    new(
        EntryId: "m3",
        InternetMessageId: "<msg3@example.org>",
        ConversationId: "conv-news",
        Subject: "Weekly Engineering Newsletter",
        SenderName: "Internal Comms",
        SenderEmail: "comms@example.org",
        Recipients: Array.Empty<string>(),
        ReceivedUtc: DateTimeOffset.Parse("2026-11-04T08:00:00Z"),
        FolderName: "Inbox",
        BodyText: "Highlights from this week."),
    new(
        EntryId: "m4",
        InternetMessageId: "<msg4@example.org>",
        ConversationId: "conv-noise",
        Subject: "Automated alert",
        SenderName: "Bot",
        SenderEmail: "noreply@example.org",
        Recipients: Array.Empty<string>(),
        ReceivedUtc: DateTimeOffset.Parse("2026-11-04T09:00:00Z"),
        FolderName: "Inbox",
        BodyText: "Ignored automated email.")
};

var rules = new MailFilterRules(
    SkipSenderPatterns: new[] { "noreply@" },
    DigestSubjectPatterns: new[] { "newsletter" });

var built1 = MailGrouping.BuildSourceRecords(sampleMessages, rules);
var built2 = MailGrouping.BuildSourceRecords(sampleMessages, rules);

// Expect 3 source files: 2026-10 thread bucket, 2026-11 thread bucket, and 2026-W45 digest (noreply skipped!).
AssertEqual(built1.Count, 3, "BuildSourceRecords count");
AssertTrue(built1[0].RelativePath!.StartsWith("mail/2026-10/mail-2026-10-28-architecture-review-", StringComparison.Ordinal), "Oct bucket path");
AssertTrue(built1[1].RelativePath!.StartsWith("mail/2026-11/mail-2026-11-02-architecture-review-", StringComparison.Ordinal), "Nov bucket path");
AssertEqual(built1[2].RelativePath, "mail/digests/mail-digest-2026-w45.md", "Digest path");
AssertEqual(built1[1].Content, built2[1].Content, "Deterministic byte-identical output");
AssertTrue(!built1[1].Content.Contains("Initial October proposal", StringComparison.Ordinal), "Quoted reply stripped");
Console.WriteLine("ok  MailGrouping monthly buckets, weekly digest, and deterministic output");

// The triage summary goes below the thread's front matter and heading; before it, the host would add a second front matter.
var withSummary = MailGrouping.InsertAfterHeading(built1[1].Content, "**In short:** A decision was made.");
AssertTrue(withSummary.StartsWith("---\n", StringComparison.Ordinal), "Summary keeps front matter first");
var headingAt = withSummary.IndexOf("\n# ", StringComparison.Ordinal);
var summaryAt = withSummary.IndexOf("**In short:**", StringComparison.Ordinal);
AssertTrue(headingAt > 0 && summaryAt > headingAt, "Summary comes after the heading");
AssertTrue(summaryAt < withSummary.IndexOf("\n## ", StringComparison.Ordinal), "Summary comes before the first message");
AssertEqual(MailGrouping.InsertAfterHeading("plain body", "**In short:** x"), "**In short:** x\n\nplain body", "Summary on top of content without front matter");
AssertEqual(MailGrouping.InsertAfterHeading(built1[1].Content, "  "), built1[1].Content, "Empty summary leaves content unchanged");
Console.WriteLine("ok  Triage summary placed below front matter and heading");

// Outlook can keep the same ConversationID when a user changes the subject mid-thread. Such messages
// must still form one source record because their stable source identity is the conversation and month.
var subjectChangedThread = new[]
{
    sampleMessages[0] with { EntryId = "subject-1", InternetMessageId = "<subject-1@example.org>", ConversationId = "conv-same", Subject = "Initial proposal", ReceivedUtc = DateTimeOffset.Parse("2026-12-02T09:00:00Z") },
    sampleMessages[0] with { EntryId = "subject-2", InternetMessageId = "<subject-2@example.org>", ConversationId = "conv-same", Subject = "Updated proposal", ReceivedUtc = DateTimeOffset.Parse("2026-12-03T09:00:00Z") },
};
var subjectChangedRecords = MailGrouping.BuildSourceRecords(
    subjectChangedThread,
    new MailFilterRules(Array.Empty<string>(), Array.Empty<string>()));
AssertEqual(subjectChangedRecords.Count, 1, "Conversation with changed subject has one source record");
AssertTrue(subjectChangedRecords[0].Content.Contains("<subject-2@example.org>", StringComparison.Ordinal), "Changed-subject message kept in conversation source");
Console.WriteLine("ok  MailGrouping groups changed-subject Outlook conversations by conversation ID");

// 4. Verify OutlookConnectorPlugin end-to-end over FakePluginHost JSON-RPC pipes with cursor checkpointing.
var fakeReader = new FakeMailReader(sampleMessages);
var connector = new OutlookConnectorPlugin(fakeReader);
var fakeHost = new FakePluginHost();

var finish1 = await fakeHost.RunPluginOnceAsync(connector, "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
AssertEqual(fakeHost.SubmittedBatches.Count, 1, "First sync submits one batch");
AssertEqual(fakeHost.SubmittedBatches[0].Records.Count, 3, "First sync submits 3 records");
AssertTrue(fakeHost.SavedState.ContainsKey("lastReceivedUtc"), "Checkpoint saved to state");

// Second run with the saved cursor sees 0 newer messages and submits nothing when overlap is disabled.
var finish2 = await fakeHost.RunPluginOnceAsync(connector, "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
AssertEqual(fakeHost.SubmittedBatches.Count, 1, "Second sync with unchanged mailbox submits nothing");
AssertTrue(finish1.GetProperty("summary").GetString()!.Contains("Synced 4 message(s)", StringComparison.Ordinal), "Summary 1");
AssertEqual(finish2.GetProperty("summary").GetString(), "No new Outlook messages since last sync", "Summary 2");
Console.WriteLine("ok  OutlookConnectorPlugin JSON-RPC protocol and checkpoint sync");

// 4a. A historical backfill reads its configured range without moving an existing normal-sync cursor backwards.
var olderMessages = new List<MailMessageItem>
{
    sampleMessages[0] with
    {
        EntryId = "old-1",
        InternetMessageId = "<old-1@example.org>",
        ConversationId = "conv-old",
        Subject = "Earlier architecture discussion",
        ReceivedUtc = DateTimeOffset.Parse("2025-01-10T08:00:00Z")
    }
};
var backfillHost = new FakePluginHost();
await backfillHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(sampleMessages)), "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
var cursorBeforeBackfill = backfillHost.SavedState["lastReceivedUtc"].GetString();
await backfillHost.RunPluginOnceAsync(
    new OutlookConnectorPlugin(new FakeMailReader(olderMessages)),
    "outlook-mail",
    "C:/Wiki/Demo",
    new { historicalStartDate = "2025-01-01" },
    command: "backfill");
AssertEqual(backfillHost.SavedState["lastReceivedUtc"].GetString(), cursorBeforeBackfill, "Backfill keeps newer normal-sync cursor");
AssertEqual(backfillHost.SubmittedBatches.Count, 2, "Historical backfill submits its source records");
Console.WriteLine("ok  OutlookConnectorPlugin historical backfill keeps the normal sync cursor");

// 4a2. Applying new mail rules to imported mail: the preview only counts, the real run removes and rebuilds.
var buildMails = Enumerable.Range(1, 3).Select(i => sampleMessages[0] with
{
    EntryId = $"build-{i}",
    InternetMessageId = $"<build-{i}@example.org>",
    ConversationId = $"build-conv-{i}",
    Subject = $"[Build succeeded] TestLab - {i}",
    SenderName = "Build Bot",
    SenderEmail = "builds@example.org",
    ReceivedUtc = DateTimeOffset.Parse($"2026-11-0{i}T07:00:00Z"),
}).ToList();
var applyPlan = MailGrouping.PlanRulesApply(
    buildMails.Concat(sampleMessages).ToList(),
    new MailFilterRules(Array.Empty<string>(), Array.Empty<string>(), Rules: new[] { new MailRule("subject", "^\\[Build succeeded\\]", "skip") }),
    MailGrouping.BuildSourceRecords(buildMails.Concat(sampleMessages), new MailFilterRules(Array.Empty<string>(), Array.Empty<string>())).Select(r => r.Id).ToHashSet());
AssertEqual(applyPlan.Removed.Count, 3, "Three build threads would be removed");
AssertEqual(applyPlan.Rebuilt.Count, 0, "Other threads are untouched");
var mixedThread = new[]
{
    sampleMessages[0] with { EntryId = "mix-1", InternetMessageId = "<mix-1@example.org>", ConversationId = "mix", Subject = "Plan", ReceivedUtc = DateTimeOffset.Parse("2026-11-10T09:00:00Z") },
    sampleMessages[0] with { EntryId = "mix-2", InternetMessageId = "<mix-2@example.org>", ConversationId = "mix", Subject = "Plan", SenderEmail = "bot@example.org", ReceivedUtc = DateTimeOffset.Parse("2026-11-11T09:00:00Z") },
};
var mixedIds = MailGrouping.BuildSourceRecords(mixedThread, new MailFilterRules(Array.Empty<string>(), Array.Empty<string>())).Select(r => r.Id).ToHashSet();
var mixedPlan = MailGrouping.PlanRulesApply(mixedThread, new MailFilterRules(Array.Empty<string>(), Array.Empty<string>(), Rules: new[] { new MailRule("sender", "<bot@example\\.org>", "skip") }), mixedIds);
AssertEqual(mixedPlan.Rebuilt.Count, 1, "A thread that loses one message is rebuilt");
AssertTrue(!mixedPlan.Rebuilt[0].Messages.Any(m => m.EntryId == "mix-2"), "The rebuilt thread leaves the matching message out");
AssertEqual(MailGrouping.PlanRulesApply(buildMails, new MailFilterRules(Array.Empty<string>(), Array.Empty<string>(), Rules: new[] { new MailRule("subject", "^\\[Build succeeded\\]", "skip") }), new HashSet<string>()).Removed.Count, 0, "Threads not in the wiki are not removed");

var applyHost = new FakePluginHost();
await applyHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(buildMails)), "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
applyHost.ManagedFiles["mail-rules"] = "{ \"rules\": [ { \"field\": \"subject\", \"pattern\": \"^\\\\[Build succeeded\\\\]\", \"action\": \"skip\" } ] }";
applyHost.AcceptedSourceIds.UnionWith(applyHost.SubmittedBatches[0].Records.Select(r => r.Id));
var previewFinish = await applyHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(Array.Empty<MailMessageItem>())), "outlook-mail", "C:/Wiki/Demo", command: "apply-rules", dryRun: true);
AssertTrue(previewFinish.GetProperty("summary").GetString()!.StartsWith("Preview: 3 thread file(s) removed", StringComparison.Ordinal), "Preview counts the removals");
AssertEqual(applyHost.SubmittedBatches.Count, 1, "Preview submits nothing");
await applyHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(Array.Empty<MailMessageItem>())), "outlook-mail", "C:/Wiki/Demo", command: "apply-rules");
AssertEqual(applyHost.SubmittedBatches.Count, 2, "Applying submits one batch");
AssertEqual(applyHost.SubmittedBatches[1].DeletedIds!.Count, 3, "Applying deletes the three build threads");
Console.WriteLine("ok  Apply mail rules to imported mail: preview counts, apply removes and rebuilds");

// 4b. A new reply in an existing thread-month rebuilds the thread file with the earlier message kept.
var growingMessages = new List<MailMessageItem>(sampleMessages)
{
    new(
        EntryId: "m5",
        InternetMessageId: "<msg5@example.org>",
        ConversationId: "conv-arch",
        Subject: "Re: Architecture Review",
        SenderName: "Jan Jansen",
        SenderEmail: "jan@example.org",
        Recipients: new[] { "Sara Lind" },
        ReceivedUtc: DateTimeOffset.Parse("2026-11-20T10:00:00Z"),
        FolderName: "Inbox",
        BodyText: "Late November decision.")
};
var growingHost = new FakePluginHost();
var growingReader = new FakeMailReader(sampleMessages);
await growingHost.RunPluginOnceAsync(new OutlookConnectorPlugin(growingReader), "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
await growingHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(growingMessages)), "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650, syncOverlapDays = 0 });
AssertEqual(growingHost.SubmittedBatches.Count, 2, "Growing thread submits a second batch");
var novThread = growingHost.SubmittedBatches[1].Records.Single();
AssertTrue(novThread.RelativePath!.StartsWith("mail/2026-11/mail-2026-11-02-architecture-review-", StringComparison.Ordinal), "Same Nov thread file");
AssertTrue(novThread.Content.Contains("November follow-up notes.", StringComparison.Ordinal), "Earlier cached message kept");
AssertTrue(novThread.Content.Contains("Late November decision.", StringComparison.Ordinal), "New message added");
Console.WriteLine("ok  OutlookConnectorPlugin rebuilds a grown thread from the staging cache");

// 4c. Attachments are processed by the host and shown in the thread; triage gets headers and counts.
var attachMessages = new List<MailMessageItem>
{
    new(
        EntryId: "a1",
        InternetMessageId: "<att1@example.org>",
        ConversationId: "conv-plan",
        Subject: "Test plan",
        SenderName: "Me Myself",
        SenderEmail: "me@example.org",
        Recipients: new[] { "Sara Lind", "Jan Jansen" },
        ReceivedUtc: DateTimeOffset.Parse("2026-12-01T09:00:00Z"),
        FolderName: "Sent Items",
        BodyText: "Here is the plan.",
        IsMine: true,
        Headers: new Dictionary<string, string> { ["Precedence"] = "bulk" },
        Attachments: new[] { new MailAttachmentItem("plan.docx", Bytes: new byte[] { 1, 2, 3 }) })
};
var attachHost = new FakePluginHost();
await attachHost.RunPluginOnceAsync(new OutlookConnectorPlugin(new FakeMailReader(attachMessages)), "outlook-mail", "C:/Wiki/Demo", new { lookbackDays = 3650 });
var attachRecord = attachHost.SubmittedBatches.Single().Records.Single();
AssertTrue(attachRecord.Content.Contains("### Attachment: plan.docx", StringComparison.Ordinal), "Attachment section");
AssertTrue(attachRecord.Content.Contains("Processed attachment", StringComparison.Ordinal), "Attachment text from host");
AssertTrue(attachRecord.Content.Contains("role: output", StringComparison.Ordinal), "Mail role output");
var facts = MailGrouping.TriageFacts(attachMessages);
AssertEqual(facts.RecipientCount, 2, "Triage recipient count");
AssertEqual(facts.AttachmentNames.Single(), "plan.docx", "Triage attachment names");
AssertTrue(facts.Headers is null, "Own mail is never treated as bulk");
AssertTrue(MailGrouping.TriageFacts(new[] { attachMessages[0] with { IsMine = false } }).Headers!.ContainsKey("Precedence"), "Bulk header passed on");
Console.WriteLine("ok  OutlookConnectorPlugin attachments, mail role, and triage facts");

// 4d. Mail rules, cleaning and the short triage text.
var manifestRules = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(repoRoot, "examples", "plugins", "outlook-mail-csharp", "plugin.json")))
    .RootElement.GetProperty("managedFiles")[0].GetProperty("defaultContent");
AssertEqual(
    string.Join("|", MailRules.Parse(manifestRules).Select(r => $"{r.Field}:{r.Pattern}:{r.Action}")),
    string.Join("|", MailRules.Defaults.Select(r => $"{r.Field}:{r.Pattern}:{r.Action}")),
    "Built-in mail rules match the manifest defaults");
var mailManifest = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(repoRoot, "examples", "plugins", "outlook-mail-csharp", "plugin.json"))).RootElement;
AssertTrue(mailManifest.GetProperty("configuration").GetProperty("defaults").GetProperty("useAiTriage").GetBoolean(), "Mail triage enabled by default");
AssertEqual(mailManifest.GetProperty("configuration").GetProperty("defaults").GetProperty("modelRole").GetString(), "light", "Mail triage default model role");
var ruleMsg = attachMessages[0] with { IsMine = false, Subject = "Accepted: Planning", Headers = null };
var userRules = MailRules.Parse(JsonDocument.Parse("""{ "rules": [ { "field": "sender", "pattern": "alerts@", "action": "digest" }, { "field": "subject", "pattern": "budget", "action": "keep", "note": "Budget topics" }, { "field": "subject", "pattern": "([", "action": "skip" } ] }""").RootElement);
AssertEqual(userRules.Count, 3, "Rules parsed");
var withDefaults = MailRules.Defaults.Concat(userRules).ToList();
AssertEqual(MailRules.Route(ruleMsg, withDefaults), MailRoute.Skip, "Calendar reply skipped");
AssertEqual(MailRules.Route(ruleMsg with { Subject = "Status", SenderEmail = "alerts@example.org" }, withDefaults), MailRoute.Digest, "Sender rule sends to digest");
AssertEqual(MailRules.Route(ruleMsg with { Subject = "Status" }, withDefaults), MailRoute.Thread, "Invalid pattern ignored");
AssertTrue(MailRules.KeepNotes(new[] { ruleMsg with { Subject = "Budget 2027" } }, withDefaults).Single().Contains("Budget topics", StringComparison.Ordinal), "Keep note passed to triage");

var dirty = "[EXTERNAL]\nHi team,\u200B the plan is ready.\nSent from my phone\n\nThis email is confidential and intended only for the recipient.\nLegal text.";
var cleanedBody = MailCleaner.CleanBody(dirty);
AssertEqual(cleanedBody, "Hi team, the plan is ready.", "Banner, invisible characters, phone line and disclaimer removed");
AssertEqual(MailCleaner.CleanBody("Fine by me.\n\nVan: Kim Lee\nVerzonden: maandag 3 november 2026\nOnderwerp: Plan\n\nOude tekst"), "Fine by me.", "Dutch quoted header block removed");
foreach (var separator in new[] { "________________________________", "---------- Forwarded message ---------", "-----Original Message-----", "-----Original Appointment-----" })
{
    var forward = $"FYI\n{separator}\nFrom: Kim Lee <kim@example.org>\nSent: Monday, 3 November 2026 10:00\nTo: Sam Example\nSubject: Release\n\nThe release moves to May.\n\nFrom: Jan Jansen\nSent: Friday\nOlder text";
    var forwardClean = MailCleaner.CleanBody(forward, keepForwarded: true);
    AssertTrue(forwardClean.Contains("The release moves to May.", StringComparison.Ordinal), $"Forwarded text kept after {separator}");
    AssertTrue(!forwardClean.Contains("Older text", StringComparison.Ordinal), $"Older quoted text removed after {separator}");
    AssertTrue(!MailCleaner.CleanBody(forward).Contains("release", StringComparison.Ordinal), $"A reply drops the quoted text after {separator}");
}
AssertEqual(MailCleaner.CleanBody("This email is intended as a reminder of the plan.\nMore text."), "This email is intended as a reminder of the plan.\nMore text.", "Ordinary 'this email is intended' line kept");
var longTail = "This message is confidential.\n" + new string('x', 2_000);
AssertTrue(MailCleaner.CleanBody(longTail).Contains("confidential", StringComparison.Ordinal), "A long text after a disclaimer line is not cut");
AssertTrue(MailCleaner.CleanBody(new string('a', 50), maxChars: 10).EndsWith("[Message shortened]", StringComparison.Ordinal), "Long body shortened");

var triageText = MailGrouping.TriageText(attachMessages);
AssertTrue(triageText.StartsWith("Thread: Test plan\nMessages: 1 (1 by me)", StringComparison.Ordinal), "Triage text header");
AssertTrue(triageText.Contains("Me: Here is the plan.", StringComparison.Ordinal), "Triage text sender line");
AssertTrue(triageText.EndsWith("Attachments: plan.docx", StringComparison.Ordinal), "Triage text attachments");
var bulkFacts = MailGrouping.TriageFacts(new[] { attachMessages[0] with { IsMine = false, Headers = new Dictionary<string, string> { ["List-Id"] = "<team.example.org>", ["Auto-Submitted"] = "no" } } });
AssertEqual(bulkFacts.Signals!.Count, 1, "List-Id is a signal; Auto-Submitted: no is not");
AssertEqual(bulkFacts.Group, "me@example.org", "Group is the first other sender");

// Rule suggestions need repeated distinct threads and derive a narrow literal sender pattern in code, not from model text.
var alertMessages = Enumerable.Range(1, 3).Select(i => attachMessages[0] with
{
    EntryId = $"alert-{i}",
    InternetMessageId = $"<alert-{i}@example.org>",
    ConversationId = $"alert-conversation-{i}",
    Subject = "Build succeeded: TestLab",
    SenderName = "Build Bot",
    SenderEmail = "build-alerts@example.org",
    ReceivedUtc = DateTimeOffset.Parse($"2026-12-{10 + i:00}T09:00:00Z"),
    IsMine = false,
    Headers = null,
    Attachments = null,
}).ToList();
var alertBuilt = MailGrouping.BuildSourceRecordsWithMessages(alertMessages, new MailFilterRules(Array.Empty<string>(), Array.Empty<string>()));
var alertDecisions = alertBuilt.ToDictionary(
    entry => entry.Record.Id,
    entry => new PluginTriageDecision(entry.Record.Id, "skip", entry.Record.Content,
        new PluginTriageVerdict("work", "none", "light", Category: "build notification", MassMail: true, Reason: "Automated build success")));
var suggestedRules = MailRuleSuggestions.Update(JsonDocument.Parse("{ \"suggestions\": [] }").RootElement, alertBuilt, alertDecisions, Array.Empty<MailRule>());
AssertEqual(suggestedRules.Count, 1, "Three automated threads suggest one rule");
AssertEqual(suggestedRules[0].Action, "skip", "Automated bulk sender suggestion skips");
var options = suggestedRules[0].Options!;
AssertEqual(options[0].Field, "subject", "Narrowest option (subject start) comes first");
AssertEqual(options[0].Pattern, "^Build succeeded: TestLab", "Subject option keeps spaces readable");
AssertEqual(suggestedRules[0].Pattern, options[0].Pattern, "Default rule is the narrowest option");
AssertTrue(options.Any(o => o.Field == "sender" && o.Pattern == "<build-alerts@example\\.org>"), "Whole-sender option offered last");
AssertTrue(options.Any(o => o.Field == "body"), "Shared body text offered as an option");
var senderRule = new MailRule("sender", options.Last().Pattern, "skip");
AssertTrue(senderRule.Matches(alertMessages[0]), "Sender option matches the 'Name <address>' text rules test");
AssertTrue(new MailRule("subject", options[0].Pattern, "skip").Matches(alertMessages[0]), "Subject option matches the subject");
AssertEqual(MailRuleSuggestions.Update(JsonDocument.Parse("{ \"suggestions\": [] }").RootElement, alertBuilt.Take(2).ToList(), alertDecisions, Array.Empty<MailRule>()).Count, 0, "Two threads do not suggest a rule");
AssertEqual(MailRuleSuggestions.Update(JsonDocument.Parse("{ \"suggestions\": [] }").RootElement, alertBuilt, alertDecisions, new[] { new MailRule("sender", "<build-alerts@example\\.org>", "skip") }).Count, 0, "Existing matching rule suppresses suggestion");
AssertEqual(MailRuleSuggestions.Update(JsonDocument.Parse("{ \"suggestions\": [] }").RootElement, alertBuilt, alertDecisions, new[] { new MailRule("subject", "^Build succeeded: TestLab", "skip") }).Count, 0, "An accepted option suppresses the suggestion");
AssertEqual(MailRuleSuggestions.CommonPrefix(new[] { "[Build succeeded] App - 1a2b", "[Build succeeded] App - 3c4d" }), "[Build succeeded] App -", "Common subject start cut at a word end");
AssertEqual(MailRuleSuggestions.CommonPrefix(new[] { "Lunch", "Lunar" }), null, "Too short a shared start gives no option");
Console.WriteLine("ok  Mail rule suggestions require repeated narrow automated evidence");

var withAttachments = "## 2026-11-03 10:00 UTC - A\n\nText\n\n### Attachment: notes.docx\n\nIntro\n\n## A heading inside the document\n\nSecret part\n\n### Attachment: plan.docx\n\nThe plan\n\n## 2026-11-04 10:00 UTC - B\n\nMore";
var trimmed = MailGrouping.RemoveAttachmentSections(withAttachments, new[] { "notes.docx" });
AssertTrue(!trimmed.Contains("Intro", StringComparison.Ordinal) && !trimmed.Contains("Secret part", StringComparison.Ordinal), "Dropped attachment removed, headings inside it too");
AssertTrue(trimmed.Contains("The plan", StringComparison.Ordinal) && trimmed.Contains("More", StringComparison.Ordinal), "Other attachment and next message kept");
Console.WriteLine("ok  Mail rules, body cleaning, triage text and attachment removal");

// 5. Verify CalendarGrouping and OutlookMeetingsPlugin over the shared C# library.
var sampleMeetings = new List<CalendarMeetingItem>
{
    new(
        EntryId: "cal-1",
        SeriesKey: "series-weekly-sync",
        Subject: "Weekly Engineering Sync",
        OrganizerName: "Sara Lind",
        OrganizerEmail: "sara@example.org",
        Attendees: new[] { "Jan Jansen", "Elena Rostova" },
        ResponseStatus: "accepted",
        IsRecurring: true,
        StartUtc: DateTimeOffset.Parse("2026-10-06T09:00:00Z"),
        EndUtc: DateTimeOffset.Parse("2026-10-06T09:30:00Z"),
        Location: "Room 4",
        BodyText: "Recurring engineering check-in."),
    new(
        EntryId: "cal-2",
        SeriesKey: "series-weekly-sync",
        Subject: "Weekly Engineering Sync",
        OrganizerName: "Sara Lind",
        OrganizerEmail: "sara@example.org",
        Attendees: new[] { "Jan Jansen", "Elena Rostova" },
        ResponseStatus: "accepted",
        IsRecurring: true,
        StartUtc: DateTimeOffset.Parse("2026-10-13T09:00:00Z"),
        EndUtc: DateTimeOffset.Parse("2026-10-13T09:30:00Z"),
        Location: "Room 4",
        BodyText: "Recurring engineering check-in."),
    new(
        EntryId: "cal-3",
        SeriesKey: null,
        Subject: "Architecture Deep Dive",
        OrganizerName: "Jan Jansen",
        OrganizerEmail: "jan@example.org",
        Attendees: new[] { "Sara Lind" },
        ResponseStatus: "organized",
        IsRecurring: false,
        StartUtc: DateTimeOffset.Parse("2026-10-20T14:00:00Z"),
        EndUtc: DateTimeOffset.Parse("2026-10-20T15:00:00Z"),
        Location: "Online",
        BodyText: "Detailed agenda covering storage layout, plugin protocol, and review workflows."),
    new(
        EntryId: "cal-4",
        SeriesKey: null,
        Subject: "Quick Catch-up",
        OrganizerName: "Jan Jansen",
        OrganizerEmail: "jan@example.org",
        Attendees: new[] { "Elena Rostova" },
        ResponseStatus: "organized",
        IsRecurring: false,
        StartUtc: DateTimeOffset.Parse("2026-10-22T10:00:00Z"),
        EndUtc: DateTimeOffset.Parse("2026-10-22T10:15:00Z"),
        Location: "Online",
        BodyText: "")
};

var meetingsPlugin = new OutlookMeetingsPlugin(new FakeCalendarReader(sampleMeetings));
var meetingsHost = new FakePluginHost();
var mFinish1 = await meetingsHost.RunPluginOnceAsync(meetingsPlugin, "outlook-meetings", "C:/Wiki/Demo", new { lookbackDays = 3650 });
AssertEqual(meetingsHost.SubmittedBatches.Count, 1, "Meetings sync submits one batch");
AssertEqual(meetingsHost.SubmittedBatches[0].Records.Count, 3, "Recurring series + agenda meeting + short monthly digest");
var meetingTriage = meetingsHost.TriageRequests.Single();
AssertEqual(meetingTriage.GetProperty("promptId").GetString(), "triage", "Meetings use their own triage prompt");
var meetingCandidates = meetingTriage.GetProperty("candidates").EnumerateArray().ToList();
AssertEqual(meetingCandidates.Count, 2, "Short-meetings digest skips triage");
AssertTrue(meetingCandidates.All(c => !c.GetProperty("triageText").GetString()!.StartsWith("---", StringComparison.Ordinal)), "Triage text has no front matter");
AssertEqual(meetingCandidates.Max(c => c.GetProperty("messageCount").GetInt32()), 2, "Series counts its occurrences");
AssertTrue(mFinish1.GetProperty("summary").GetString()!.Contains("Synced 4 meeting(s)", StringComparison.Ordinal), "Meetings summary");
Console.WriteLine("ok  OutlookMeetingsPlugin recurring series, agenda, and short-meetings grouping");

// 5b. Closed months are written once and then left alone; an open month is rebuilt with its cached meetings.
var octLate = sampleMeetings[3] with { EntryId = "cal-5", Subject = "Late note", StartUtc = DateTimeOffset.Parse("2026-10-30T10:00:00Z") };
var closedBefore = DateTimeOffset.Parse("2026-11-01T00:00:00Z");
AssertEqual(CalendarGrouping.SelectAffectedMeetings(sampleMeetings, new[] { octLate }, closedBefore).Count, 0, "Closed month not rewritten");
AssertEqual(CalendarGrouping.SelectAffectedMeetings(Array.Empty<CalendarMeetingItem>(), new[] { octLate }, closedBefore).Count, 1, "Closed month first import");
var openMonth = DateTimeOffset.Parse("2026-10-01T00:00:00Z");
var affected = CalendarGrouping.SelectAffectedMeetings(sampleMeetings, new[] { octLate }, openMonth);
AssertTrue(affected.Any(m => m.EntryId == "cal-4") && affected.Any(m => m.EntryId == "cal-5"), "Open month rebuilt with cached short meetings");
Console.WriteLine("ok  CalendarGrouping keeps closed months and rebuilds open ones from the cache");

// 5b. Private meetings and large meetings you did not accept are left out.
var calRules = new CalendarFilterRules(Array.Empty<string>());
var manyInvitees = Enumerable.Range(1, 40).Select(i => $"Person {i}").ToList();
var baseMeeting = sampleMeetings[2];
AssertTrue(!CalendarGrouping.IsKeptByRules(baseMeeting with { IsPrivate = true }, calRules), "Private meeting left out");
AssertTrue(CalendarGrouping.IsKeptByRules(baseMeeting with { IsPrivate = true }, calRules with { SkipPrivate = false }), "Private meeting kept when allowed");
AssertTrue(!CalendarGrouping.IsKeptByRules(baseMeeting with { Attendees = manyInvitees, ResponseStatus = "none" }, calRules), "Large unanswered invitation left out");
AssertTrue(CalendarGrouping.IsKeptByRules(baseMeeting with { Attendees = manyInvitees, ResponseStatus = "accepted" }, calRules), "Large accepted meeting kept");
AssertTrue(CalendarGrouping.IsKeptByRules(baseMeeting with { Attendees = manyInvitees, ResponseStatus = "none" }, calRules with { MaxInviteesUnlessAttending = 0 }), "Limit 0 keeps all");
Console.WriteLine("ok  CalendarGrouping privacy and large-meeting rules");

// 6. Verify OutlookPeoplePlugin writes contact photos via wiki.writeMedia, places profile card under # Heading,
//    and PluginConfigurationException reports needsAttention cleanly without crashing.
var samplePeople = new List<OutlookPersonRecord>
{
    new(
        DisplayName: "Sara Lind",
        Email: "sara@example.org",
        JobTitle: "Principal Architect",
        Department: "Platform",
        OfficeLocation: "Building A",
        ManagerName: "Elena Rostova",
        DirectReports: new[] { "Jan Jansen" },
        PhotoBytes: new byte[] { 0xFF, 0xD8, 0xFF, 0xE0 },
        PhotoExt: ".jpg")
};

var peoplePlugin = new OutlookPeoplePlugin(new FakePeopleReader(samplePeople));
var peopleHost = new FakePluginHost();
peopleHost.WikiPages["wiki/people/sara-lind.md"] = "---\ntitle: Sara Lind\n---\n\n# Sara Lind\n\nLeads architecture reviews.\n";
peopleHost.WikiPages["wiki/people/elena-rostova.md"] = "---\ntitle: Elena Rostova\n---\n\n# Elena Rostova\n";
peopleHost.WikiPages["wiki/people/jan-jansen.md"] = "---\ntitle: Jan Jansen\n---\n\n# Jan Jansen\n";

var pFinish = await peopleHost.RunPluginOnceAsync(peoplePlugin, "outlook-people", "C:/Wiki/Demo", new { updatePersonPages = true });
AssertTrue(peopleHost.WrittenMediaBase64.ContainsKey("people/sara-lind.jpg"), "Photo written to wiki/media/people/sara-lind.jpg");
var updatedSara = peopleHost.WikiPages["wiki/people/sara-lind.md"];
var h1Idx = updatedSara.IndexOf("# Sara Lind", StringComparison.Ordinal);
var cardIdx = updatedSara.IndexOf("<!-- outlook-people:profile:start -->", StringComparison.Ordinal);
var notesIdx = updatedSara.IndexOf("Leads architecture reviews.", StringComparison.Ordinal);
AssertTrue(h1Idx >= 0 && cardIdx > h1Idx && notesIdx > cardIdx, "Profile card and photo placed right beneath # Heading");
AssertTrue(updatedSara.Contains("![Photo of Sara Lind](../media/people/sara-lind.jpg)", StringComparison.Ordinal), "Markdown photo link");
AssertTrue(updatedSara.Contains("reports to [[people/elena-rostova|Elena Rostova]]", StringComparison.Ordinal), "Manager wiki link");
AssertTrue(updatedSara.Contains("team: [[people/jan-jansen|Jan Jansen]]", StringComparison.Ordinal), "Direct report wiki link");
AssertTrue(pFinish.GetProperty("summary").GetString()!.Contains("1 photo(s) saved", StringComparison.Ordinal), "Photo count in summary");

// Verify OutlookPeoplePlugin reads commented people-rules.json aliases via files.read.
var aliasPeople = new List<OutlookPersonRecord>
{
    new(
        DisplayName: "S. Lind",
        Email: "sara@example.org",
        JobTitle: "Chief Architect",
        Department: "Platform",
        OfficeLocation: "Building A",
        ManagerName: null,
        DirectReports: Array.Empty<string>(),
        PhotoBytes: null,
        PhotoExt: ".jpg")
};
var aliasHost = new FakePluginHost();
aliasHost.WikiPages["wiki/people/sara-lind.md"] = "---\ntitle: Sara Lind\n---\n\n# Sara Lind\n";
aliasHost.ManagedFiles["people-rules"] = "// Explanatory comment header\n{\n  \"version\": 1,\n  \"rules\": [\n    // Map S. Lind to sara-lind\n    { \"kind\": \"alias\", \"mention\": \"S. Lind\", \"targetSlug\": \"sara-lind\", }\n  ]\n}\n";
await aliasHost.RunPluginOnceAsync(new OutlookPeoplePlugin(new FakePeopleReader(aliasPeople)), "outlook-people", "C:/Wiki/Demo", new { updatePersonPages = true });
AssertTrue(aliasHost.WikiPages["wiki/people/sara-lind.md"].Contains("Chief Architect", StringComparison.Ordinal), "Commented people-rules alias matched Outlook contact to wiki/people/sara-lind.md");

var unconfiguredHost = new FakePluginHost();
var cfgFinish = await unconfiguredHost.RunPluginOnceAsync(new UnconfiguredMailPlugin(), "outlook-mail", "C:/Wiki/Demo", new { });
AssertEqual(cfgFinish.GetProperty("summary").GetString(), "Waiting for setup", "PluginConfigurationException finishes cleanly");
AssertTrue(cfgFinish.GetProperty("needsAttention").GetString()!.Contains("Classic Outlook is not running", StringComparison.Ordinal), "needsAttention reported");
Console.WriteLine("ok  OutlookPeoplePlugin photos, header profile cards, and clean setup guidance");

return 0;

sealed class FakeMailReader(IReadOnlyList<MailMessageItem> all) : IMailSourceReader
{
    public PluginHealthStatus CheckHealth() => new(true);

    public IReadOnlyList<MailMessageItem> ReadMessagesSince(
        IReadOnlyList<string> folderNames,
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken,
        bool includeSubfolders = false,
        bool startOutlookIfNeeded = false) =>
        all.Where(m => m.ReceivedUtc > sinceUtc).ToList();
}

sealed class FakeCalendarReader(IReadOnlyList<CalendarMeetingItem> all) : ICalendarSourceReader
{
    public PluginHealthStatus CheckHealth() => new(true);

    public IReadOnlyList<CalendarMeetingItem> ReadMeetingsSince(
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken) =>
        all.Where(m => m.StartUtc > sinceUtc).ToList();
}

sealed class FakePeopleReader(IReadOnlyList<OutlookPersonRecord> all) : IPeopleDirectoryReader
{
    public PluginHealthStatus CheckHealth() => new(true);

    public IReadOnlyList<OutlookPersonRecord> ResolvePeople(
        IReadOnlyList<string> queries,
        string? photoFolder,
        CancellationToken cancellationToken) =>
        all.Where(p => queries.Any(q => q.Equals(p.DisplayName, StringComparison.OrdinalIgnoreCase))).ToList();
}

sealed class UnconfiguredMailPlugin : ILlmWikiPlugin
{
    public Task<PluginHealthStatus> CheckHealthAsync(string projectPath, CancellationToken cancellationToken) =>
        Task.FromResult(new PluginHealthStatus(false, "Classic Outlook is not running"));

    public Task<PluginCommandOutput> ExecuteAsync(PluginRunContext context, CancellationToken cancellationToken) =>
        throw new PluginConfigurationException("Classic Outlook is not running. Start Classic Outlook on Windows, then run this connector again.");
}
