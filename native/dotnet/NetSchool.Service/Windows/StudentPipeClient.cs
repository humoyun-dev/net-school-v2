using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace NetSchool.Service;

// UI tomoni. Task 4 `ServiceLink` shu faylni havola orqali ulaydi (boshqa xizmat fayli kerak emas). Quvur serveri SCM'dagi
// `NetSchoolStudent` jarayoni ekani tekshiriladi, aks holda o'quvchi yaratgan soxta serverga ulanib qolinmaydi.
// Identification darajasi: server UI nomidan ish bajara olmaydi. Quvur nomini xizmat UI buyruq qatorida beradi (`--pipe`).
internal static partial class StudentPipeClient
{
    public const string ServiceName = "NetSchoolStudent";

    // `netschool-student-<sessiya>-<128 bit hex>`: xizmat har sessiya quvuri uchun yangi tasodifiy nom yaratadi.
    public static bool IsValidName(string name) => NameShape().IsMatch(name);

    [GeneratedRegex(@"^netschool-student-[0-9]{1,10}-[0-9a-f]{32}\z")]
    private static partial Regex NameShape();

    [SupportedOSPlatform("windows")]
    public static NamedPipeClientStream Connect(string name, int expectedServerPid, TimeSpan timeout)
    {
        if (!IsValidName(name)) throw new ArgumentException($"quvur nomi yaroqsiz: {name}", nameof(name));
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification);
        try
        {
            client.Connect(timeout);
            if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) || pid == 0 || pid != expectedServerPid)
                throw new UnauthorizedAccessException($"quvur serveri ({pid}) {ServiceName} jarayoni emas");
            return client;
        }
        catch
        {
            client.Dispose();
            throw;
        }
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int processId);
}

internal sealed partial class ServiceHandle() : SafeHandleZeroOrMinusOneIsInvalid(true)
{
    protected override bool ReleaseHandle() => CloseServiceHandle(handle);

    [LibraryImport("advapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CloseServiceHandle(nint handle);
}

// Xizmat menejeriga faqat kerakli huquq bilan murojaat.
[SupportedOSPlatform("windows")]
internal static partial class Scm
{
    public const int ServiceDoesNotExist = 1060;

    public static ServiceHandle OpenService(string name, uint access)
    {
        using var manager = OpenSCManagerW(null, null, 0x0001 /* SC_MANAGER_CONNECT */);
        if (manager.IsInvalid) throw new Win32Exception(Marshal.GetLastPInvokeError(), "SCM ochilmadi");
        var service = OpenServiceW(manager, name, access);
        if (service.IsInvalid)
        {
            var error = Marshal.GetLastPInvokeError();
            service.Dispose();
            throw new Win32Exception(error, $"{name} xizmati ochilmadi");
        }
        return service;
    }

    // Xizmat qaydi bormi (holatidan qat'i nazar). Boshqa xato istisno beradi.
    public static bool Exists(string name)
    {
        try
        {
            OpenService(name, 0x0004 /* SERVICE_QUERY_STATUS */).Dispose();
            return true;
        }
        catch (Win32Exception e) when (e.NativeErrorCode == ServiceDoesNotExist) { return false; }
    }

    // Qayd bormi va ishlayaptimi (SERVICE_RUNNING). Boshqa xato istisno beradi.
    public static unsafe (bool Installed, bool Running) State(string name)
    {
        try
        {
            using var service = OpenService(name, 0x0004 /* SERVICE_QUERY_STATUS */);
            var status = stackalloc uint[9];
            if (!QueryServiceStatusEx(service, 0 /* SC_STATUS_PROCESS_INFO */, status, 36, out _)) throw new Win32Exception(Marshal.GetLastPInvokeError());
            return (true, status[1] == 4);
        }
        catch (Win32Exception e) when (e.NativeErrorCode == ServiceDoesNotExist) { return (false, false); }
    }

    // Ishlab turgan xizmat jarayonining PID'i (to'xtagan bo'lsa 0).
    public static unsafe int ProcessId(string name)
    {
        using var service = OpenService(name, 0x0004 /* SERVICE_QUERY_STATUS */);
        var status = stackalloc uint[9];
        if (!QueryServiceStatusEx(service, 0 /* SC_STATUS_PROCESS_INFO */, status, 36, out _)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        return (int)status[7];
    }

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial ServiceHandle OpenSCManagerW(string? machine, string? database, uint access);

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial ServiceHandle OpenServiceW(ServiceHandle manager, string name, uint access);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool QueryServiceStatusEx(ServiceHandle service, int level, void* buffer, uint size, out uint needed);
}
