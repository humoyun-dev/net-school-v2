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
        ProcessSecurity.EnablePrivilege("SeBackupPrivilege");
        ProcessSecurity.EnablePrivilege("SeRestorePrivilege");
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

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int RegLoadKeyW(nint key, string subKey, string file);

    [LibraryImport("advapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int RegUnLoadKeyW(nint key, string subKey);
}
