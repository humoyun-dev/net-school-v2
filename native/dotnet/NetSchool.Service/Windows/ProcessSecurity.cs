using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using System.Runtime.Versioning;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace NetSchool.Service;

// Xizmat va u ochadigan UI jarayonining xavfsizlik deskriptorlari (Go `session/sddl.go`, `install.ServiceSDDL`).
// UI jarayoni: SYSTEM va Administrators to'liq; o'quvchi va OWNER RIGHTS (S-1-3-4) faqat SYNCHRONIZE, READ_CONTROL va
// *_QUERY_LIMITED_INFORMATION. OWNER RIGHTS egasining yashirin READ_CONTROL/WRITE_DAC huquqini bekor qiladi: o'quvchi
// `taskkill /f` qila olmaydi, jarayonni muzlata, xotirasiga yoza yoki DACL'ni qayta yoza olmaydi.
// Cheklov: UI keyin o'zi ochadigan jarayon va iplarga tokenning standart DACL'i qo'llanadi (ADR 0014, 3-band).
internal static partial class ProcessSecurity
{
    // SYSTEM boshqaradi, Administrators hammasini qiladi, interaktiv (IU) va xizmat (SU) foydalanuvchilari faqat holatni
    // so'raydi: to'xtatish, o'chirish, DACL'ni o'zgartirish yo'q (ADR 0014).
    public const string ServiceSddl = "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)";
    public static IReadOnlyList<int> RecoveryDelaysMs { get; } = [1_000, 1_000, 5_000];
    public const int RecoveryResetSeconds = 86_400;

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

    // Xizmat o'z qaydiga DACL va qulaganda qayta ishga tushirishni qo'yadi (o'rnatuvchidan mustaqil kafolat; Task 18 da MSI
    // ham shu qiymatlarni yozadi). Nol bo'lmagan kod bilan chiqish ham qulash hisoblanadi.
    [SupportedOSPlatform("windows")]
    public static unsafe void ProtectService(string name)
    {
        const uint writeDac = 0x0004_0000, changeConfig = 0x0002, start = 0x0010;
        using var service = Scm.OpenService(name, writeDac | changeConfig | start);
        using var sd = Descriptor(ServiceSddl);
        if (!SetServiceObjectSecurity(service, 4 /* DACL_SECURITY_INFORMATION */, sd)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var actions = stackalloc ScAction[RecoveryDelaysMs.Count];
        for (var i = 0; i < RecoveryDelaysMs.Count; i++) actions[i] = new ScAction { Type = 1 /* SC_ACTION_RESTART */, Delay = (uint)RecoveryDelaysMs[i] };
        var failure = new FailureActions { ResetPeriod = RecoveryResetSeconds, Count = (uint)RecoveryDelaysMs.Count, Actions = actions };
        if (!ChangeServiceConfig2W(service, 2 /* SERVICE_CONFIG_FAILURE_ACTIONS */, &failure)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var nonCrash = 1;
        if (!ChangeServiceConfig2W(service, 4 /* SERVICE_CONFIG_FAILURE_ACTIONS_FLAG */, &nonCrash)) throw new Win32Exception(Marshal.GetLastPInvokeError());
    }

    private struct ScAction
    {
        public int Type;
        public uint Delay;
    }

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
    private static partial bool SetServiceObjectSecurity(ServiceHandle service, uint info, LocalAllocHandle sd);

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
