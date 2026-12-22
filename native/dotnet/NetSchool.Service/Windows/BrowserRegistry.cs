using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Chrome/Edge siyosati reyestri: HKLM ning 64-bit ko'rinishi (sinovda HKCU ostidagi kalit). Kalit huquqlari Go
// `browser/acl_windows.go` dagidek: faqat SYSTEM va Administrators yozadi.
[SupportedOSPlatform("windows")]
internal sealed partial class BrowserRegistry(RegistryHive hive = RegistryHive.LocalMachine, string prefix = "",
    string? sddl = BrowserRegistry.PolicyKeySddl) : IBrowserRegistry
{
    public const string PolicyKeySddl = "O:BAD:PAI(A;CI;KA;;;SY)(A;CI;KA;;;BA)(A;CI;KR;;;AU)(A;CI;KR;;;AC)" +
        "(A;CI;KR;;;S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681)";

    private RegistryKey Root() => RegistryKey.OpenBaseKey(hive, RegistryView.Registry64);

    // REG_SZ -> string, REG_DWORD -> uint, boshqa tur -> boshqa obyekt (ustiga yozilmaydi), yo'q -> null.
    public object? Read(string key, string name)
    {
        using var root = Root();
        using var opened = root.OpenSubKey(prefix + key);
        var value = opened?.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (value == null) return null;
        return (opened!.GetValueKind(name), value) switch
        {
            (RegistryValueKind.String, string text) => text,
            (RegistryValueKind.DWord, int number) => unchecked((uint)number),
            _ => new object(),
        };
    }

    public IReadOnlyList<string> Names(string key)
    {
        using var root = Root();
        using var opened = root.OpenSubKey(prefix + key);
        return opened?.GetValueNames() ?? [];
    }

    public void Write(string key, string name, object value)
    {
        using var root = Root();
        using var opened = root.CreateSubKey(prefix + key, writable: true);
        if (value is uint number) opened.SetValue(name, unchecked((int)number), RegistryValueKind.DWord);
        else opened.SetValue(name, (string)value, RegistryValueKind.String);
    }

    public void Delete(string key, string name)
    {
        using var root = Root();
        using var opened = root.OpenSubKey(prefix + key, writable: true);
        opened?.DeleteValue(name, throwOnMissingValue: false);
    }

    public bool Secure(IReadOnlyList<string> keys)
    {
        if (sddl == null) return false;
        // Kutilgan qiymat ham o'qiladigani bilan bir xil yo'ldan: RegistrySecurity ACE'larni SID bo'yicha qayta tartiblaydi.
        var expected = new RegistrySecurity();
        expected.SetSecurityDescriptorSddlForm(sddl, Parts);
        var wanted = Canonical(expected);
        using var descriptor = ProcessSecurity.Descriptor(sddl);
        var changed = false;
        using var root = Root();
        foreach (var path in keys)
        {
            // Faqat mavjud kalitlar (Go `secureKeys`): yozadiganlarimiz shu paytgacha yaratilgan.
            using var key = root.OpenSubKey(prefix + path, RegistryKeyPermissionCheck.ReadWriteSubTree,
                RegistryRights.ReadKey | RegistryRights.ChangePermissions | RegistryRights.TakeOwnership);
            if (key == null) continue;
            if (Canonical(key.GetAccessControl(Parts)) == wanted) continue;
            // `SetAccessControl` emas: deskriptor o'zicha yoziladi (Wine u yo'lda "himoyalangan" bayrog'ini tashlaydi).
            var error = RegSetKeySecurity(key.Handle, 0x8000_0000 | 0x4 | 0x1 /* PROTECTED_DACL | DACL | OWNER */, descriptor);
            if (error != 0) throw new Win32Exception(error, $"{path} huquqi o'rnatilmadi");
            if (Canonical(key.GetAccessControl(Parts)) is var set && set != wanted) throw new IOException($"{path} huquqi o'rnatilmadi: {set}");
            changed = true;
        }
        return changed;
    }

    private const AccessControlSections Parts = AccessControlSections.Owner | AccessControlSections.Access;

    // "AI" bayrog'i tizim tomonidan qo'yiladi: taqqoslashga kirmaydi.
    private static string Canonical(RegistrySecurity security) =>
        security.GetSecurityDescriptorSddlForm(Parts).Replace("D:PAI(", "D:P(", StringComparison.Ordinal);

    // `browser-restore`: jurnal faqat tekshirilgan katalogdan ishlatiladi. `aside` — `DataDir.EnsureProtected` chetga olgan
    // ishonchsiz katalog: o'quvchi yoza olgan jurnal administrator nomidan HKLM'ga yozmaydi.
    public static void Restore(string? aside, BrowserJournal journal)
    {
        if (aside != null) throw new IOException($"helper katalogi ishonchsiz edi ({aside} ga olindi): undagi jurnal ishlatilmadi");
        journal.Restore();
        journal.Forget();
    }

    [LibraryImport("advapi32.dll")]
    private static partial int RegSetKeySecurity(SafeRegistryHandle key, uint info, LocalAllocHandle descriptor);
}
