using System.Runtime.Versioning;
using System.Security.AccessControl;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Chrome/Edge siyosati reyestri: HKLM ning 64-bit ko'rinishi (sinovda HKCU ostidagi kalit). Kalit huquqlari Go
// `browser/acl_windows.go` dagidek: faqat SYSTEM va Administrators yozadi.
[SupportedOSPlatform("windows")]
internal sealed class BrowserRegistry(RegistryHive hive = RegistryHive.LocalMachine, string prefix = "",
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
        const AccessControlSections parts = AccessControlSections.Owner | AccessControlSections.Access;
        var wanted = Canonical(sddl);
        var changed = false;
        using var root = Root();
        foreach (var path in keys)
        {
            // Faqat mavjud kalitlar (Go `secureKeys`): yozadiganlarimiz shu paytgacha yaratilgan.
            using var key = root.OpenSubKey(prefix + path, RegistryKeyPermissionCheck.ReadWriteSubTree,
                RegistryRights.ReadKey | RegistryRights.ChangePermissions | RegistryRights.TakeOwnership);
            if (key == null) continue;
            string Current() => Canonical(key.GetAccessControl(parts).GetSecurityDescriptorSddlForm(parts));
            if (Current() == wanted) continue;
            var security = new RegistrySecurity();
            security.SetSecurityDescriptorSddlForm(sddl, parts);
            key.SetAccessControl(security);
            if (Current() is var set && set != wanted) throw new IOException($"{path} huquqi o'rnatilmadi: {set}");
            changed = true;
        }
        return changed;
    }

    // "AI" bayrog'i tizim tomonidan qo'yiladi: taqqoslashga kirmaydi.
    private static string Canonical(string descriptor) =>
        new RawSecurityDescriptor(descriptor).GetSddlForm(AccessControlSections.Owner | AccessControlSections.Access)
            .Replace("D:PAI(", "D:P(", StringComparison.Ordinal);
}
