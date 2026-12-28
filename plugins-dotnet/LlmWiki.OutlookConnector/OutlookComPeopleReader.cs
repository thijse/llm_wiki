using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public sealed record OutlookPersonRecord(
    string DisplayName,
    string Email,
    string? JobTitle = null,
    string? Department = null,
    string? OfficeLocation = null,
    string? ManagerName = null,
    string? ManagerEmail = null,
    IReadOnlyList<string>? DirectReports = null,
    byte[]? PhotoBytes = null,
    string PhotoExt = ".jpg");

public interface IPeopleDirectoryReader
{
    PluginHealthStatus CheckHealth();
    IReadOnlyList<OutlookPersonRecord> ResolvePeople(
        IReadOnlyList<string> queries,
        string? photoFolder,
        CancellationToken cancellationToken);
}

/// <summary>
/// Resolves colleague profiles, manager/team links, and contact photos from a running Classic
/// Outlook session (Global Address List + Contacts) and an optional local photo cache folder.
/// </summary>
public sealed class OutlookComPeopleReader : IPeopleDirectoryReader
{
    private static readonly string[] PhotoExtensions = [".jpg", ".jpeg", ".png", ".webp"];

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

    public IReadOnlyList<OutlookPersonRecord> ResolvePeople(
        IReadOnlyList<string> queries,
        string? photoFolder,
        CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Classic Outlook COM is only supported on Windows");
        }

        return ResolveFromRunningOutlookWindows(queries, photoFolder, cancellationToken);
    }

    [SupportedOSPlatform("windows")]
    private static object? TryGetActiveOutlookOnWindows()
    {
        var hrClsid = NativePeopleOle.CLSIDFromProgID("Outlook.Application", out var clsid);
        if (hrClsid < 0) return null;
        var hrActive = NativePeopleOle.GetActiveObject(ref clsid, nint.Zero, out var unk);
        return hrActive >= 0 ? unk : null;
    }

    [SupportedOSPlatform("windows")]
    private static IReadOnlyList<OutlookPersonRecord> ResolveFromRunningOutlookWindows(
        IReadOnlyList<string> queries,
        string? photoFolder,
        CancellationToken ct)
    {
        var outlook = TryGetActiveOutlookOnWindows()
                      ?? throw new PluginConfigurationException(
                          "Classic Outlook is not running. Start Classic Outlook on Windows, then run this connector again.");

        object? ns = null;
        var results = new List<OutlookPersonRecord>();
        var seenKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        try
        {
            ns = InvokeMethod(outlook, "GetNamespace", "MAPI")
                 ?? throw new InvalidOperationException("Could not open Outlook MAPI namespace");

            foreach (var rawQuery in queries)
            {
                ct.ThrowIfCancellationRequested();
                var query = rawQuery.Trim();
                if (string.IsNullOrEmpty(query)) continue;

                object? recipient = null;
                object? addrEntry = null;
                object? exUser = null;
                object? manager = null;
                object? reports = null;
                object? contact = null;

                try
                {
                    recipient = InvokeMethod(ns, "CreateRecipient", query);
                    if (recipient is null) continue;
                    var resolvedObj = InvokeMethod(recipient, "Resolve");
                    if (resolvedObj is false) continue;

                    addrEntry = GetProp(recipient, "AddressEntry");
                    if (addrEntry is null) continue;

                    exUser = InvokeMethod(addrEntry, "GetExchangeUser");
                    var rawName = (exUser is not null ? GetProp(exUser, "Name") as string : null)
                                  ?? GetProp(addrEntry, "Name") as string
                                  ?? query;
                    var displayName = NormalizeDisplayName(rawName);
                    var email = (exUser is not null ? GetProp(exUser, "PrimarySmtpAddress") as string : null)
                                ?? (GetProp(addrEntry, "Address") as string ?? string.Empty);
                    if (!email.Contains('@')) email = string.Empty;

                    var dedupKey = !string.IsNullOrEmpty(email) ? email : displayName;
                    if (!seenKeys.Add(dedupKey)) continue;

                    var jobTitle = CleanOptional(exUser is not null ? GetProp(exUser, "JobTitle") as string : null);
                    var department = CleanOptional(exUser is not null ? GetProp(exUser, "Department") as string : null);
                    var office = CleanOptional(exUser is not null ? GetProp(exUser, "OfficeLocation") as string : null);

                    string? managerName = null;
                    string? managerEmail = null;
                    if (exUser is not null)
                    {
                        manager = InvokeMethod(exUser, "GetExchangeUserManager");
                        if (manager is not null)
                        {
                            var mgrRaw = CleanOptional(GetProp(manager, "Name") as string);
                            if (mgrRaw is not null) managerName = NormalizeDisplayName(mgrRaw);
                            managerEmail = CleanOptional(GetProp(manager, "PrimarySmtpAddress") as string);
                        }

                        reports = InvokeMethod(exUser, "GetDirectReports");
                        var reportNames = ReadAddressEntriesNames(reports);

                        contact = InvokeMethod(addrEntry, "GetContact");
                        var photo = ExtractContactPhoto(contact)
                                    ?? LoadPhotoFromFolder(photoFolder, displayName, email);

                        results.Add(new OutlookPersonRecord(
                            DisplayName: displayName,
                            Email: email,
                            JobTitle: jobTitle,
                            Department: department,
                            OfficeLocation: office,
                            ManagerName: managerName,
                            ManagerEmail: managerEmail,
                            DirectReports: reportNames,
                            PhotoBytes: photo?.Bytes,
                            PhotoExt: photo?.Ext ?? ".jpg"));
                    }
                    else
                    {
                        contact = InvokeMethod(addrEntry, "GetContact");
                        var photo = ExtractContactPhoto(contact)
                                    ?? LoadPhotoFromFolder(photoFolder, displayName, email);

                        results.Add(new OutlookPersonRecord(
                            DisplayName: displayName,
                            Email: email,
                            PhotoBytes: photo?.Bytes,
                            PhotoExt: photo?.Ext ?? ".jpg"));
                    }
                }
                finally
                {
                    ReleaseCom(contact);
                    ReleaseCom(reports);
                    ReleaseCom(manager);
                    ReleaseCom(exUser);
                    ReleaseCom(addrEntry);
                    ReleaseCom(recipient);
                }
            }

            return results;
        }
        finally
        {
            ReleaseCom(ns);
            ReleaseCom(outlook);
        }
    }

    [SupportedOSPlatform("windows")]
    private static List<string> ReadAddressEntriesNames(object? entries)
    {
        var list = new List<string>();
        if (entries is null) return list;
        var count = GetProp(entries, "Count") is int c ? c : 0;
        var limit = Math.Min(count, 25);
        for (var i = 1; i <= limit; i++)
        {
            object? item = null;
            try
            {
                item = InvokeMethod(entries, "Item", i);
                var raw = CleanOptional(item is not null ? GetProp(item, "Name") as string : null);
                if (raw is not null) list.Add(NormalizeDisplayName(raw));
            }
            finally
            {
                ReleaseCom(item);
            }
        }
        list.Sort(StringComparer.OrdinalIgnoreCase);
        return list;
    }

    [SupportedOSPlatform("windows")]
    private static (byte[] Bytes, string Ext)? ExtractContactPhoto(object? contact)
    {
        if (contact is null) return null;
        if (GetProp(contact, "HasPicture") is not true) return null;

        object? attachments = null;
        try
        {
            attachments = GetProp(contact, "Attachments");
            if (attachments is null) return null;
            var count = GetProp(attachments, "Count") is int c ? c : 0;
            for (var i = 1; i <= count; i++)
            {
                object? att = null;
                try
                {
                    att = InvokeMethod(attachments, "Item", i);
                    if (att is null) continue;
                    var fileName = GetProp(att, "FileName") as string ?? string.Empty;
                    var ext = Path.GetExtension(fileName).ToLowerInvariant();
                    if (!fileName.Contains("ContactPicture", StringComparison.OrdinalIgnoreCase) &&
                        !PhotoExtensions.Contains(ext))
                    {
                        continue;
                    }

                    var normalizedExt = PhotoExtensions.Contains(ext) ? ext : ".jpg";
                    var tempFile = Path.Combine(Path.GetTempPath(), $"llmwiki-photo-{Guid.NewGuid():N}{normalizedExt}");
                    try
                    {
                        InvokeMethod(att, "SaveAsFile", tempFile);
                        if (File.Exists(tempFile))
                        {
                            var bytes = File.ReadAllBytes(tempFile);
                            if (bytes.Length > 0) return (bytes, normalizedExt);
                        }
                    }
                    finally
                    {
                        try { if (File.Exists(tempFile)) File.Delete(tempFile); } catch { /* ignore */ }
                    }
                }
                finally
                {
                    ReleaseCom(att);
                }
            }
        }
        finally
        {
            ReleaseCom(attachments);
        }

        return null;
    }

    public static (byte[] Bytes, string Ext)? LoadPhotoFromFolder(
        string? photoFolder,
        string displayName,
        string email)
    {
        if (string.IsNullOrWhiteSpace(photoFolder) || !Directory.Exists(photoFolder))
        {
            return null;
        }

        var rootFull = Path.GetFullPath(photoFolder);
        var slug = WikiTextHelpers.Slugify(displayName);
        var stems = new List<string> { slug };
        if (!string.IsNullOrWhiteSpace(email))
        {
            var lower = email.Trim().ToLowerInvariant();
            stems.Add(lower);
            var localPart = lower.Split('@')[0];
            if (!string.IsNullOrEmpty(localPart)) stems.Add(localPart);
        }

        foreach (var stem in stems)
        {
            foreach (var ext in PhotoExtensions)
            {
                foreach (var sub in new[] { Path.Combine(rootFull, stem + ext), Path.Combine(rootFull, "photos", stem + ext) })
                {
                    var full = Path.GetFullPath(sub);
                    if (!full.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase)) continue;
                    if (File.Exists(full))
                    {
                        var bytes = File.ReadAllBytes(full);
                        if (bytes.Length > 0) return (bytes, ext);
                    }
                }
            }
        }
        return null;
    }

    public static string NormalizeDisplayName(string raw)
    {
        var trimmed = (raw ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(trimmed)) return "Unknown Person";
        var commaIdx = trimmed.IndexOf(',', StringComparison.Ordinal);
        if (commaIdx > 0)
        {
            var last = trimmed[..commaIdx].Trim();
            var first = trimmed[(commaIdx + 1)..].Trim();
            if (!string.IsNullOrEmpty(first) && !string.IsNullOrEmpty(last) && !first.Contains(','))
            {
                return $"{first} {last}";
            }
        }
        return trimmed;
    }

    private static string? CleanOptional(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private static object? GetProp(object target, string name)
    {
        try
        {
            return target.GetType().InvokeMember(
                name,
                BindingFlags.GetProperty,
                binder: null,
                target,
                args: null);
        }
        catch
        {
            return null;
        }
    }

    private static object? InvokeMethod(object target, string name, params object[] args)
    {
        try
        {
            return target.GetType().InvokeMember(
                name,
                BindingFlags.InvokeMethod,
                binder: null,
                target,
                args);
        }
        catch
        {
            return null;
        }
    }

    [SupportedOSPlatform("windows")]
    private static void ReleaseCom(object? obj)
    {
        if (obj is not null && Marshal.IsComObject(obj))
        {
            try { Marshal.ReleaseComObject(obj); } catch { /* ignore */ }
        }
    }
}

internal static partial class NativePeopleOle
{
    [DllImport("ole32.dll", CharSet = CharSet.Unicode)]
    internal static extern int CLSIDFromProgID(string lpszProgID, out Guid pclsid);

    [DllImport("oleaut32.dll")]
    internal static extern int GetActiveObject(
        ref Guid rclsid,
        nint pvReserved,
        [MarshalAs(UnmanagedType.IUnknown)] out object? ppunk);
}
