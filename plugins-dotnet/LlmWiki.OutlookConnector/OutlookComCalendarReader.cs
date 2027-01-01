using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using LlmWiki.Mail;
using LlmWiki.PluginSdk;

namespace LlmWiki.OutlookConnector;

public interface ICalendarSourceReader
{
    PluginHealthStatus CheckHealth();
    IReadOnlyList<CalendarMeetingItem> ReadMeetingsSince(
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken);
}

/// <summary>
/// Late-bound Classic Outlook COM calendar reader sharing the active Outlook session check.
/// </summary>
public sealed class OutlookComCalendarReader : ICalendarSourceReader
{
    private const int OlFolderCalendar = 9;
    private const int AppointmentItemClass = 26; // olAppointment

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

    public IReadOnlyList<CalendarMeetingItem> ReadMeetingsSince(
        DateTimeOffset sinceUtc,
        CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Classic Outlook COM is only supported on Windows");
        }

        return ReadFromRunningOutlookWindows(sinceUtc, cancellationToken);
    }

    [SupportedOSPlatform("windows")]
    private static object? TryGetActiveOutlookOnWindows()
    {
        var hrClsid = NativeCalendarOle.CLSIDFromProgID("Outlook.Application", out var clsid);
        if (hrClsid < 0) return null;
        var hrActive = NativeCalendarOle.GetActiveObject(ref clsid, nint.Zero, out var unk);
        return hrActive >= 0 ? unk : null;
    }

    [SupportedOSPlatform("windows")]
    private static IReadOnlyList<CalendarMeetingItem> ReadFromRunningOutlookWindows(
        DateTimeOffset sinceUtc,
        CancellationToken ct)
    {
        var outlook = TryGetActiveOutlookOnWindows()
                      ?? throw new PluginConfigurationException(
                          "Classic Outlook is not running. Start Classic Outlook on Windows, then run this connector again.");
        object? ns = null;
        object? folder = null;
        object? items = null;
        var collected = new List<CalendarMeetingItem>();
        var horizonUtc = DateTimeOffset.UtcNow.AddDays(14);

        try
        {
            ns = InvokeMethod(outlook, "GetNamespace", "MAPI")
                 ?? throw new InvalidOperationException("Could not open Outlook MAPI namespace");
            folder = InvokeMethod(ns, "GetDefaultFolder", OlFolderCalendar)
                     ?? throw new InvalidOperationException("Could not open Outlook Calendar folder");
            items = GetProp(folder, "Items");
            if (items is null) return collected;

            SetProp(items, "IncludeRecurrences", true);
            InvokeMethod(items, "Sort", "[Start]", true);

            var count = GetProp(items, "Count") is int c ? c : 0;
            for (var i = 1; i <= count; i++)
            {
                ct.ThrowIfCancellationRequested();
                object? item = null;
                try
                {
                    item = InvokeMethod(items, "Item", i);
                    if (item is null) continue;
                    var itemClass = GetProp(item, "Class") is int cls ? cls : 0;
                    if (itemClass != AppointmentItemClass) continue;

                    if (GetProp(item, "Start") is not DateTime startLocal) continue;
                    var startUtc = ToUtcOffset(startLocal);
                    if (startUtc > horizonUtc) continue;
                    if (startUtc <= sinceUtc) break;

                    var endUtc = GetProp(item, "End") is DateTime endLocal
                        ? ToUtcOffset(endLocal)
                        : startUtc.AddMinutes(30);

                    var entryId = GetProp(item, "EntryID") as string ?? string.Empty;
                    if (string.IsNullOrEmpty(entryId)) continue;

                    var globalId = GetProp(item, "GlobalAppointmentID") as string;
                    var subject = GetProp(item, "Subject") as string ?? "(No subject)";
                    var organizer = GetProp(item, "Organizer") as string ?? string.Empty;
                    var required = GetProp(item, "RequiredAttendees") as string ?? string.Empty;
                    var optional = GetProp(item, "OptionalAttendees") as string ?? string.Empty;
                    var location = GetProp(item, "Location") as string ?? string.Empty;
                    var body = GetProp(item, "Body") as string ?? string.Empty;
                    var isRecurring = GetProp(item, "IsRecurring") is bool rec && rec;
                    var responseCode = GetProp(item, "ResponseStatus") is int rc ? rc : 0;
                    // Outlook's Sensitivity: 0 normal, 1 personal, 2 private, 3 confidential.
                    var sensitivity = GetProp(item, "Sensitivity") is int sv ? sv : 0;

                    var attendees = string.Join(";", new[] { required, optional })
                        .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                        .Distinct(StringComparer.OrdinalIgnoreCase)
                        .ToList();

                    collected.Add(new CalendarMeetingItem(
                        EntryId: entryId,
                        SeriesKey: isRecurring ? (globalId ?? subject) : null,
                        Subject: subject,
                        OrganizerName: organizer,
                        OrganizerEmail: string.Empty,
                        Attendees: attendees,
                        ResponseStatus: MapResponseStatus(responseCode),
                        IsRecurring: isRecurring,
                        StartUtc: startUtc,
                        EndUtc: endUtc,
                        Location: location,
                        BodyText: body,
                        IsPrivate: sensitivity >= 2));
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
            ReleaseCom(ns);
            ReleaseCom(outlook);
        }

        return collected;
    }

    private static DateTimeOffset ToUtcOffset(DateTime dt) =>
        new(dt.Kind == DateTimeKind.Utc ? dt : dt.ToUniversalTime(), TimeSpan.Zero);

    private static string MapResponseStatus(int code) => code switch
    {
        1 => "organized",
        2 => "tentative",
        3 => "accepted",
        4 => "declined",
        _ => "none"
    };

    private static object? GetProp(object target, string propName) =>
        target.GetType().InvokeMember(propName, BindingFlags.GetProperty, null, target, null);

    private static void SetProp(object target, string propName, object value) =>
        target.GetType().InvokeMember(propName, BindingFlags.SetProperty, null, target, new[] { value });

    private static object? InvokeMethod(object target, string methodName, params object[] args) =>
        target.GetType().InvokeMember(methodName, BindingFlags.InvokeMethod, null, target, args);

    private static void ReleaseCom(object? comObj)
    {
        if (comObj is not null && OperatingSystem.IsWindows() && Marshal.IsComObject(comObj))
        {
            Marshal.ReleaseComObject(comObj);
        }
    }
}

internal static partial class NativeCalendarOle
{
    [DllImport("ole32.dll", CharSet = CharSet.Unicode)]
    internal static extern int CLSIDFromProgID(string lpszProgID, out Guid pclsid);

    [DllImport("oleaut32.dll")]
    internal static extern int GetActiveObject(
        ref Guid rclsid,
        nint pvReserved,
        [MarshalAs(UnmanagedType.IUnknown)] out object ppunk);
}
