using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using LlmWiki.Mail;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public interface IMailSourceReader
{
    PluginHealthStatus CheckHealth();
    IReadOnlyList<MailMessageItem> ReadMessagesSince(
        IReadOnlyList<string> folderNames,
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken);
    bool OpenMail(string? entryId, string? internetMessageId) => false;
}

/// <summary>
/// Late-bound Classic Outlook COM reader using GetActiveObject so it attaches only to an already
/// running Outlook desktop session and never launches a hidden Outlook instance.
/// </summary>
public sealed class OutlookComMailReader : IMailSourceReader
{
    private const int OlFolderInbox = 6;
    private const int OlFolderSentMail = 5;
    private const int MailItemClass = 43; // olMail

    public PluginHealthStatus CheckHealth()
    {
        if (!OperatingSystem.IsWindows())
        {
            return new PluginHealthStatus(false, "Classic Outlook COM is only supported on Windows");
        }

        var app = TryGetActiveOutlookOnWindows();
        if (app is null)
        {
            return new PluginHealthStatus(false, "Classic Outlook is not running");
        }

        ReleaseCom(app);
        return new PluginHealthStatus(true);
    }

    public IReadOnlyList<MailMessageItem> ReadMessagesSince(
        IReadOnlyList<string> folderNames,
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Classic Outlook COM is only supported on Windows");
        }

        // Overlap by 1 day so replies or Sent Items copies arriving near the boundary merge cleanly.
        var overlappedSince = sinceUtc.AddDays(-1);
        return ReadFromRunningOutlookWindows(folderNames, overlappedSince, cancellationToken);
    }

    public bool OpenMail(string? entryId, string? internetMessageId)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(entryId)) return false;
        var outlook = TryGetActiveOutlookOnWindows();
        if (outlook is null) return false;
        object? ns = null;
        object? item = null;
        try
        {
            ns = InvokeMethod(outlook, "GetNamespace", "MAPI");
            if (ns is null) return false;
            item = InvokeMethod(ns, "GetItemFromID", entryId);
            if (item is null) return false;
            InvokeMethod(item, "Display", false);
            return true;
        }
        catch
        {
            return false;
        }
        finally
        {
            ReleaseCom(item);
            ReleaseCom(ns);
            ReleaseCom(outlook);
        }
    }

    [SupportedOSPlatform("windows")]
    private static object? TryGetActiveOutlookOnWindows()
    {
        var hrClsid = NativeOle.CLSIDFromProgID("Outlook.Application", out var clsid);
        if (hrClsid < 0) return null;
        var hrActive = NativeOle.GetActiveObject(ref clsid, nint.Zero, out var unk);
        return hrActive >= 0 ? unk : null;
    }

    [SupportedOSPlatform("windows")]
    private static IReadOnlyList<MailMessageItem> ReadFromRunningOutlookWindows(
        IReadOnlyList<string> folderNames,
        DateTimeOffset sinceUtc,
        CancellationToken ct)
    {
        var outlook = TryGetActiveOutlookOnWindows()
                      ?? throw new PluginConfigurationException(
                          "Classic Outlook is not running. Start Classic Outlook on Windows, then run this connector again.");
        object? ns = null;
        var collected = new List<MailMessageItem>();

        try
        {
            ns = InvokeMethod(outlook, "GetNamespace", "MAPI")
                 ?? throw new InvalidOperationException("Could not open Outlook MAPI namespace");

            var (ownerName, ownerAddress) = ReadCurrentUserIdentity(ns);

            foreach (var rawName in folderNames)
            {
                ct.ThrowIfCancellationRequested();
                var folderName = rawName.Trim();
                if (string.IsNullOrEmpty(folderName)) continue;

                var folder = ResolveFolder(ns, folderName);
                if (folder is null) continue;
                var storeId = GetProp(folder, "StoreID") as string;

                object? items = null;
                try
                {
                    items = GetProp(folder, "Items");
                    if (items is null) continue;
                    InvokeMethod(items, "Sort", "[ReceivedTime]", true);

                    var countObj = GetProp(items, "Count");
                    var count = countObj is int c ? c : 0;

                    for (var i = 1; i <= count; i++)
                    {
                        ct.ThrowIfCancellationRequested();
                        object? item = null;
                        try
                        {
                            item = InvokeMethod(items, "Item", i);
                            if (item is null) continue;
                            var itemClass = GetProp(item, "Class") is int cls ? cls : 0;
                            if (itemClass != MailItemClass) continue;

                            var receivedObj = GetProp(item, "ReceivedTime");
                            if (receivedObj is not DateTime receivedLocal) continue;
                            var receivedUtc = new DateTimeOffset(
                                receivedLocal.Kind == DateTimeKind.Utc
                                    ? receivedLocal
                                    : receivedLocal.ToUniversalTime(),
                                TimeSpan.Zero);

                            // Items are sorted descending by ReceivedTime; stop once older than cursor.
                            if (receivedUtc <= sinceUtc) break;

                            var entryId = GetProp(item, "EntryID") as string ?? string.Empty;
                            if (string.IsNullOrEmpty(entryId)) continue;

                            var convId = GetProp(item, "ConversationID") as string;
                            var internetMsgId = ReadMapiPropertyString(item, "http://schemas.microsoft.com/mapi/proptag/0x1035001F") ?? convId;
                            var transportHeaders = ReadMapiPropertyString(item, "http://schemas.microsoft.com/mapi/proptag/0x007D001F");
                            var headers = ParseBulkHeaders(transportHeaders);
                            var subject = GetProp(item, "Subject") as string ?? "(No subject)";
                            var senderName = GetProp(item, "SenderName") as string ?? string.Empty;
                            var senderEmail = GetProp(item, "SenderEmailAddress") as string ?? string.Empty;
                            var toStr = GetProp(item, "To") as string ?? string.Empty;
                            var ccStr = GetProp(item, "CC") as string ?? string.Empty;
                            var body = GetProp(item, "Body") as string ?? string.Empty;
                            var isMine =
                                folderName.Contains("Sent", StringComparison.OrdinalIgnoreCase) ||
                                (!string.IsNullOrEmpty(ownerAddress) && senderEmail.Equals(ownerAddress, StringComparison.OrdinalIgnoreCase)) ||
                                (!string.IsNullOrEmpty(ownerName) && senderName.Equals(ownerName, StringComparison.OrdinalIgnoreCase));
                            var attachments = ReadAttachments(item);

                            var recipients = string.Join(";", new[] { toStr, ccStr })
                                .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                                .Distinct(StringComparer.OrdinalIgnoreCase)
                                .ToList();

                            collected.Add(new MailMessageItem(
                                EntryId: entryId,
                                InternetMessageId: internetMsgId,
                                ConversationId: convId,
                                Subject: subject,
                                SenderName: senderName,
                                SenderEmail: senderEmail,
                                Recipients: recipients,
                                ReceivedUtc: receivedUtc,
                                FolderName: folderName,
                                BodyText: body,
                                StoreId: storeId,
                                IsMine: isMine,
                                Headers: headers,
                                Attachments: attachments));
                        }
                        finally
                        {
                            ReleaseCom(item);
                        }
                    }
                }
                finally
                {
                    ReleaseCom(items);
                    ReleaseCom(folder);
                }
            }

            return collected;
        }
        finally
        {
            ReleaseCom(ns);
            ReleaseCom(outlook);
        }
    }

    [SupportedOSPlatform("windows")]
    private static object? ResolveFolder(object ns, string folderName)
    {
        if (folderName.Equals("Inbox", StringComparison.OrdinalIgnoreCase))
        {
            return InvokeMethod(ns, "GetDefaultFolder", OlFolderInbox);
        }
        if (folderName.Equals("Sent Items", StringComparison.OrdinalIgnoreCase) ||
            folderName.Equals("Sent", StringComparison.OrdinalIgnoreCase))
        {
            return InvokeMethod(ns, "GetDefaultFolder", OlFolderSentMail);
        }
        var inbox = InvokeMethod(ns, "GetDefaultFolder", OlFolderInbox);
        if (inbox is null) return null;
        object? subFolders = null;
        try
        {
            subFolders = GetProp(inbox, "Folders");
            return subFolders is not null ? InvokeMethod(subFolders, "Item", folderName) : null;
        }
        catch
        {
            return null;
        }
        finally
        {
            ReleaseCom(subFolders);
            ReleaseCom(inbox);
        }
    }

    private static (string Name, string Address) ReadCurrentUserIdentity(object ns)
    {
        object? cur = null;
        try
        {
            cur = GetProp(ns, "CurrentUser");
            if (cur is null) return (string.Empty, string.Empty);
            var name = GetProp(cur, "Name") as string ?? string.Empty;
            var addr = GetProp(cur, "Address") as string ?? string.Empty;
            return (name, addr);
        }
        catch
        {
            return (string.Empty, string.Empty);
        }
        finally
        {
            ReleaseCom(cur);
        }
    }

    private static string? ReadMapiPropertyString(object item, string schemaUri)
    {
        object? pa = null;
        try
        {
            pa = GetProp(item, "PropertyAccessor");
            if (pa is null) return null;
            return InvokeMethod(pa, "GetProperty", schemaUri) as string;
        }
        catch
        {
            return null;
        }
        finally
        {
            ReleaseCom(pa);
        }
    }

    private static IReadOnlyDictionary<string, string>? ParseBulkHeaders(string? rawHeaders)
    {
        if (string.IsNullOrWhiteSpace(rawHeaders)) return null;
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var line in rawHeaders.Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries))
        {
            var idx = line.IndexOf(':');
            if (idx <= 0) continue;
            var key = line[..idx].Trim();
            if (key.Equals("List-Unsubscribe", StringComparison.OrdinalIgnoreCase) ||
                key.Equals("Precedence", StringComparison.OrdinalIgnoreCase))
            {
                dict[key] = line[(idx + 1)..].Trim();
            }
        }
        return dict.Count > 0 ? dict : null;
    }

    private static IReadOnlyList<MailAttachmentItem>? ReadAttachments(object item)
    {
        object? atts = null;
        try
        {
            atts = GetProp(item, "Attachments");
            if (atts is null) return null;
            var count = GetProp(atts, "Count") is int c ? c : 0;
            if (count <= 0) return null;
            var list = new List<MailAttachmentItem>();
            var tempDir = Path.Combine(Path.GetTempPath(), "llmwiki-mail-att");
            Directory.CreateDirectory(tempDir);
            for (var idx = 1; idx <= Math.Min(count, 10); idx++)
            {
                object? att = null;
                try
                {
                    att = InvokeMethod(atts, "Item", idx);
                    if (att is null) continue;
                    var fileName = GetProp(att, "FileName") as string ?? $"attachment-{idx}";
                    var size = GetProp(att, "Size") is int sz ? sz : 0;
                    if (size <= 0 || size > 10 * 1024 * 1024) continue;
                    var tmpPath = Path.Combine(tempDir, $"{Guid.NewGuid():N}_{Path.GetFileName(fileName)}");
                    InvokeMethod(att, "SaveAsFile", tmpPath);
                    var bytes = File.ReadAllBytes(tmpPath);
                    try { File.Delete(tmpPath); } catch { /* ignore */ }
                    list.Add(new MailAttachmentItem(fileName, Bytes: bytes));
                }
                catch
                {
                    // Skip unreadable attachment.
                }
                finally
                {
                    ReleaseCom(att);
                }
            }
            return list.Count > 0 ? list : null;
        }
        catch
        {
            return null;
        }
        finally
        {
            ReleaseCom(atts);
        }
    }

    private static object? GetProp(object comObj, string name) =>
        comObj.GetType().InvokeMember(name, BindingFlags.GetProperty, null, comObj, null);

    private static object? InvokeMethod(object comObj, string name, params object[] args) =>
        comObj.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, comObj, args);

    private static void ReleaseCom(object? comObj)
    {
        if (OperatingSystem.IsWindows() && comObj is not null && Marshal.IsComObject(comObj))
        {
            Marshal.FinalReleaseComObject(comObj);
        }
    }

    private static class NativeOle
    {
        [DllImport("ole32.dll", CharSet = CharSet.Unicode)]
        public static extern int CLSIDFromProgID(string lpszProgID, out Guid pclsid);

        [DllImport("oleaut32.dll", PreserveSig = true)]
        public static extern int GetActiveObject(
            ref Guid rclsid,
            nint pvReserved,
            [MarshalAs(UnmanagedType.IUnknown)] out object? ppunk);
    }
}
