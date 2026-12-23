using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace NetSchool.Service;

// Xizmat va u ochadigan UI jarayonining xavfsizlik deskriptorlari (Go `session/sddl.go`, `install.ServiceSDDL`).
// Himoyalangan: faqat UI jarayon obyekti va uning birinchi ipi. SYSTEM va Administrators to'liq; o'quvchi va OWNER RIGHTS
// (S-1-3-4) faqat SYNCHRONIZE, READ_CONTROL va *_QUERY_LIMITED_INFORMATION oladi. OWNER RIGHTS egasining yashirin
// READ_CONTROL/WRITE_DAC huquqini bekor qiladi. Shuning uchun o'quvchi OpenProcess/OpenThread orqali UI ni to'xtata
// (`taskkill /f`), muzlata, xotirasiga yoza, dastagini nusxalay yoki DACL'ni qayta yoza olmaydi.
// Himoyalanmagan (ADR 0014, 3-band, Go bilan bir xil): UI keyin yaratadigan iplar va bola jarayonlar (tokenning standart
// DACL'i). Bir ish stoli va bir integrity darajasidagi oyna xabarlari, global SetWindowsHookEx/SetWinEventHook hook'lari.
// HKCU dagi COM/shell almashtirishlari. O'quvchining o'z sessiyasidan kod kiritish shu yo'llar bilan hali mumkin.
internal static partial class ProcessSecurity
{
    // SYSTEM boshqaradi, Administrators hammasini qiladi, interaktiv (IU) va xizmat (SU) foydalanuvchilari faqat holatni
    // so'raydi: to'xtatish, o'chirish, DACL'ni o'zgartirish yo'q (ADR 0014).
    public const string ServiceSddl = "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)";
    public static IReadOnlyList<int> RecoveryDelaysMs { get; } = [1_000, 1_000, 5_000];
    public const int RecoveryResetSeconds = 86_400;
    public static IReadOnlyList<(int Type, uint Delay)> RecoveryActions { get; } = [.. RecoveryDelaysMs.Select(ms => (1 /* SC_ACTION_RESTART */, (uint)ms))];

    // O'rnatuvchi (administrator) `sc.exe` ga beradigan qat'iy argumentlar: SYSTEM va avtomatik start, o'quvchi to'xtata
    // olmaydigan DACL, qulaganda (nol bo'lmagan kod ham) 1/1/5 s da qayta ishga tushish.
    public static string[][] ServiceCommands(string name) =>
    [
        ["config", name, "obj=", "LocalSystem", "start=", "auto"],
        ["sdset", name, ServiceSddl],
        ["failure", name, "reset=", $"{RecoveryResetSeconds}", "actions=", string.Join('/', RecoveryDelaysMs.Select(ms => $"restart/{ms}"))],
        ["failureflag", name, "1"],
    ];

    // `IsInRole` tokenni nusxalaydi (DuplicateTokenEx): faqat Query huquqi bilan ochilgan dastak "Access denied" beradi.
    [SupportedOSPlatform("windows")]
    public static bool IsAdministrator()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
    }

    [SupportedOSPlatform("windows")]
    public static bool IsLocalSystem()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User?.IsWellKnown(WellKnownSidType.LocalSystemSid) == true;
    }

    // Token'da bor, lekin o'chirilgan huquqni yoqadi (jarayon oxirigacha).
    [SupportedOSPlatform("windows")]
    public static void EnablePrivilege(string privilege)
    {
        if (!OpenProcessToken(-1 /* GetCurrentProcess */, 0x20 | 0x8 /* ADJUST_PRIVILEGES | QUERY */, out var raw))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), "jarayon tokeni ochilmadi");
        using var token = new KernelHandle(raw);
        if (!LookupPrivilegeValueW(null, privilege, out var luid)) throw new Win32Exception(Marshal.GetLastPInvokeError(), privilege);
        var state = new TokenPrivileges { Count = 1, Luid = luid, Attributes = 2 /* SE_PRIVILEGE_ENABLED */ };
        // Huquq tokenda bo'lmasa chaqiruv muvaffaqiyatli qaytadi, xato esa 1300 (ERROR_NOT_ALL_ASSIGNED).
        if (!AdjustTokenPrivileges(token, false, in state, 0, 0, 0) || Marshal.GetLastPInvokeError() == 1300)
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{privilege} yoqilmadi");
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct TokenPrivileges
    {
        public uint Count;
        public long Luid;
        public uint Attributes;
    }

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool OpenProcessToken(nint process, uint access, out nint token);

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool LookupPrivilegeValueW(string? system, string name, out long luid);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool AdjustTokenPrivileges(KernelHandle token, [MarshalAs(UnmanagedType.Bool)] bool disableAll, in TokenPrivileges state,
        uint length, nint previous, nint returnLength);

    public const int AllAccess = 0x1f_ffff;
    // SYNCHRONIZE | READ_CONTROL | PROCESS_QUERY_LIMITED_INFORMATION.
    public const int UserProcessAccess = 0x0010_0000 | 0x0002_0000 | 0x1000;
    // SYNCHRONIZE | READ_CONTROL | THREAD_QUERY_LIMITED_INFORMATION.
    public const int UserThreadAccess = 0x0010_0000 | 0x0002_0000 | 0x0800;

    // Bo'sh SID: SYSTEM jarayoni (foydalanuvchi ACE'si yo'q).
    public static string ProtectedSddl(string userSid) => Sddl(UserProcessAccess, userSid);

    // Birinchi ip (UI oynalari unga tegishli).
    public static string ThreadSddl(string userSid) => Sddl(UserThreadAccess, userSid);

    private static string Sddl(int limited, string userSid)
    {
        var sddl = $"D:P(A;;0x{AllAccess:x};;;SY)(A;;0x{AllAccess:x};;;BA)(A;;0x{limited:x};;;OW)";
        return userSid.Length == 0 ? sddl : sddl + $"(A;;0x{limited:x};;;{CheckSid(userSid)})";
    }

    // SDDL ichiga satr qo'yishdan oldin: `)(A;;GA;;;WD` kabi qo'shimcha ACE kiritilmasin.
    public static string CheckSid(string sid) =>
        SidShape().IsMatch(sid) ? sid : throw new ArgumentException($"foydalanuvchi SID'i yaroqsiz: {sid}", nameof(sid));

    [GeneratedRegex(@"^S-1-[0-9]+(-[0-9]+)+\z")]
    private static partial Regex SidShape();

    [SupportedOSPlatform("windows")]
    public static LocalAllocHandle Descriptor(string sddl) =>
        ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out var sd, 0) ? sd : throw new Win32Exception(Marshal.GetLastPInvokeError(), $"SDDL o'qilmadi: {sddl}");

    // Recovery yo'q bo'lsa yozadi va qayta o'qib tekshiradi. Xato faqat ogohlantirish: xizmat usiz ham ishlayveradi.
    // MSI buni yoza olmaydi (`WriteRecovery`), `setup` esa `sc.exe` bilan ham yozadi.
    public static void EnsureRecovery(Func<bool> configured, Action write, Action<string> warn)
    {
        try
        {
            if (configured()) return;
            write();
            if (!configured()) warn("Xizmat recovery'si yozildi, lekin o'qilganda 1/1/5 s emas");
        }
        catch (Exception e) { warn($"Xizmat qulaganda qayta ishga tushmaydi, 1/1/5 s recovery o'rnatilmadi: {e.Message}"); }
    }

    // `after` faqat `start` tugagach (SCM'da Running) va fonda yuradi: qaytgan vazifani kutish shart emas.
    public static async Task<Task> AfterStartAsync(Func<Task> start, Action after)
    {
        await start();
        return Task.Run(after);
    }

    // SYSTEM tokeni Administrators a'zosi, shuning uchun DACL'ning BA ACE'si unga SERVICE_CHANGE_CONFIG beradi. Restart amali
    // uchun dastakda SERVICE_START ham shart (Windows Installer uni so'ramaydi, MSI jadvali shu sababdan ishlamaydi).
    [SupportedOSPlatform("windows")]
    public static unsafe void WriteRecovery(string name)
    {
        using var service = Scm.OpenService(name, 0x0001 | 0x0002 | 0x0010 /* SERVICE_QUERY_CONFIG | CHANGE_CONFIG | START */);
        var actions = stackalloc ScAction[RecoveryActions.Count];
        for (var i = 0; i < RecoveryActions.Count; i++) actions[i] = new ScAction { Type = RecoveryActions[i].Type, Delay = RecoveryActions[i].Delay };
        var info = new FailureActions { ResetPeriod = RecoveryResetSeconds, Count = (uint)RecoveryActions.Count, Actions = actions };
        if (!ChangeServiceConfig2W(service, 2 /* SERVICE_CONFIG_FAILURE_ACTIONS */, &info))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{name} recovery yozilmadi");
    }

    // Qulaganda qayta ishga tushirish sozlanganmi.
    [SupportedOSPlatform("windows")]
    public static unsafe bool RecoveryConfigured(string name)
    {
        using var service = Scm.OpenService(name, 0x0001 /* SERVICE_QUERY_CONFIG */);
        var buffer = stackalloc byte[8 * 1024];
        if (!QueryServiceConfig2W(service, 2 /* SERVICE_CONFIG_FAILURE_ACTIONS */, buffer, 8 * 1024, out _))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{name} recovery o'qilmadi");
        var info = (FailureActions*)buffer;
        var actions = new List<(int Type, uint Delay)>();
        for (var i = 0; i < info->Count; i++) actions.Add((info->Actions[i].Type, info->Actions[i].Delay));
        return RecoveryMatches(info->ResetPeriod, actions);
    }

    // Kamida 1/1/5 s qayta ishga tushirish (keyingi amallar ham restart bo'lishi mumkin) va 86400 s da nollanish.
    public static bool RecoveryMatches(uint resetSeconds, IReadOnlyList<(int Type, uint Delay)> actions) =>
        resetSeconds == RecoveryResetSeconds && actions.Count >= RecoveryDelaysMs.Count &&
        actions.Select((a, i) => a.Type == 1 /* SC_ACTION_RESTART */ && a.Delay == (i < RecoveryDelaysMs.Count ? RecoveryDelaysMs[i] : RecoveryDelaysMs[^1])).All(ok => ok);

    [StructLayout(LayoutKind.Sequential)]
    private struct ScAction
    {
        public int Type;
        public uint Delay;
    }

    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct FailureActions
    {
        public uint ResetPeriod;
        public char* RebootMessage;
        public char* Command;
        public uint Count;
        public ScAction* Actions;
    }

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out LocalAllocHandle sd, nint size);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool QueryServiceConfig2W(ServiceHandle service, uint level, void* buffer, uint size, out uint needed);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool ChangeServiceConfig2W(ServiceHandle service, uint level, void* info);
}

// LocalAlloc bilan ajratilgan xotira (SDDL'dan olingan SD).
internal sealed partial class LocalAllocHandle() : SafeHandleZeroOrMinusOneIsInvalid(true)
{
    protected override bool ReleaseHandle() => LocalFree(handle) == 0;

    [LibraryImport("kernel32.dll")]
    private static partial nint LocalFree(nint memory);
}

// Oddiy yadro dastagi (token, jarayon, ip, Job).
internal sealed partial class KernelHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    public KernelHandle() : base(true) { }

    public KernelHandle(nint handle) : base(true) => SetHandle(handle);

    protected override bool ReleaseHandle() => CloseHandle(handle);

    [LibraryImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CloseHandle(nint handle);
}
