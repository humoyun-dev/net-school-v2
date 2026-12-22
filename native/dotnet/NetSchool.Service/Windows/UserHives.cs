using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go `install/hives_windows.go`: kirmagan foydalanuvchining `NTUSER.DAT` i `HKU\<SID>` ga yuklanadi (faqat o'chirishda).
// Yuklash uchun SeBackup va SeRestore kerak (SYSTEM tokenida bor, lekin o'chirilgan).
[SupportedOSPlatform("windows")]
internal sealed partial class UserHives : IUserHives, IProfileList
{
    private const string ProfileList = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\";
    private static readonly nint HkeyUsers = unchecked((int)0x8000_0003);

    public bool Loaded(string sid)
    {
        using var key = Registry.Users.OpenSubKey(sid);
        return key != null;
    }

    public string? Profile(string sid) => UserProfiles.Resolve(this, sid);

    private static RegistryKey? Entry(string name)
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        return machine.OpenSubKey(ProfileList + name);
    }

    public bool Exists(string key)
    {
        using var entry = Entry(key);
        return entry != null;
    }

    public string? ImagePath(string key)
    {
        using var entry = Entry(key);
        if (entry == null) return null;
        // REG_EXPAND_SZ ochilib o'qiladi. Nisbiy yoki yo'q qiymat "profil yo'q" deb olinmaydi.
        var path = entry.GetValue("ProfileImagePath") as string;
        return path != null && Path.IsPathFullyQualified(path) ? path : throw new IOException($"ProfileImagePath yaroqsiz: {path}");
    }

    public void Stat(string path) => File.GetAttributes(path);

    public IDisposable Load(string sid, string ntuserDat)
    {
        Enable("SeBackupPrivilege");
        Enable("SeRestorePrivilege");
        // Reg* funksiyalari xato kodini qaytaradi (GetLastError emas).
        var error = RegLoadKeyW(HkeyUsers, sid, ntuserDat);
        return error == 0 ? new Unload(sid) : throw new Win32Exception(error, $"{ntuserDat} yuklanmadi");
    }

    private sealed class Unload(string sid) : IDisposable
    {
        // Boshqa jarayon (masalan antivirus) kalitni ochib turgan bo'lsa tushirish vaqtincha rad etiladi: 10 s qayta uriniladi.
        public void Dispose()
        {
            var deadline = Environment.TickCount64 + 10_000;
            while (RegUnLoadKeyW(HkeyUsers, sid) is var error && error != 0)
            {
                if (Environment.TickCount64 > deadline) throw new Win32Exception(error, $@"HKU\{sid} tushirilmadi");
                Thread.Sleep(500);
            }
        }
    }

    private static void Enable(string privilege)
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

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int RegLoadKeyW(nint key, string subKey, string file);

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int RegUnLoadKeyW(nint key, string subKey);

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
}
