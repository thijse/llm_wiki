using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using LlmWiki.Mail;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public interface IMailSourceReader
{
    HealthStatus CheckHealth();
    IReadOnlyList<MailMessageItem> ReadMessagesSince(
        IReadOnlyList<string> folderNames,
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken);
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

    public HealthStatus CheckHealth()
    {
        if (!OperatingSystem.IsWindows())
        {
            return new HealthStatus(false, "Classic Outlook COM is only supported on Windows");
        }

        var app = TryGetActiveOutlookOnWindows();
        if (app is null)
        {
            return new HealthStatus(false, "Classic Outlook is not running");
        }

        ReleaseCom(app);
        return new HealthStatus(true);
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

        return ReadFromRunningOutlookWindows(folderNames, sinceUtc, cancellationToken);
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

            foreach (var rawName in folderNames)
            {
                ct.ThrowIfCancellationRequested();
                var folderName = rawName.Trim();
                if (string.IsNullOrEmpty(folderName)) continue;

                var folder = ResolveFolder(ns, folderName);
                if (folder is null) continue;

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
                            var subject = GetProp(item, "Subject") as string ?? "(No subject)";
                            var senderName = GetProp(item, "SenderName") as string ?? string.Empty;
                            var senderEmail = GetProp(item, "SenderEmailAddress") as string ?? string.Empty;
                            var toStr = GetProp(item, "To") as string ?? string.Empty;
                            var ccStr = GetProp(item, "CC") as string ?? string.Empty;
                            var body = GetProp(item, "Body") as string ?? string.Empty;

                            var recipients = string.Join(";", new[] { toStr, ccStr })
                                .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                                .Distinct(StringComparer.OrdinalIgnoreCase)
                                .ToList();

                            collected.Add(new MailMessageItem(
                                EntryId: entryId,
                                InternetMessageId: convId,
                                ConversationId: convId,
                                Subject: subject,
                                SenderName: senderName,
                                SenderEmail: senderEmail,
                                Recipients: recipients,
                                ReceivedUtc: receivedUtc,
                                FolderName: folderName,
                                BodyText: body));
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
