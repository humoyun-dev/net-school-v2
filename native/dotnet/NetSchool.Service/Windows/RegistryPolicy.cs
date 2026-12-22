using System.Globalization;
using System.Runtime.Versioning;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// `IRegistry` ning Windows realizatsiyasi (Go `policy/registry_windows.go`). Faqat REG_DWORD.
[SupportedOSPlatform("windows")]
internal sealed class RegistryPolicy : IRegistry
{
    public uint? Read(string root, string key, string name)
    {
        var (hive, path) = Resolve(root, key);
        using var opened = hive.OpenSubKey(path);
        if (opened?.GetValue(name) is not { } value) return null;
        // Boshqa turdagi qiymatni ustiga yozsak, uni qaytarib bo'lmaydi.
        return opened.GetValueKind(name) == RegistryValueKind.DWord
            ? unchecked((uint)(int)value)
            : throw new InvalidDataException($"{root}\\{key} [{name}] REG_DWORD emas");
    }

    public void Write(string root, string key, string name, uint value)
    {
        var (hive, path) = Resolve(root, key);
        using var opened = hive.CreateSubKey(path, writable: true);
        opened.SetValue(name, unchecked((int)value), RegistryValueKind.DWord);
    }

    public void Delete(string root, string key, string name)
    {
        var (hive, path) = Resolve(root, key);
        using var opened = hive.OpenSubKey(path, writable: true);
        opened?.DeleteValue(name, throwOnMissingValue: false);
    }

    private static (RegistryKey Hive, string Path) Resolve(string root, string key)
    {
        if (root == "HKLM") return (Registry.LocalMachine, key);
        var sid = root.StartsWith(@"HKU\", StringComparison.Ordinal) && PolicyJournal.IsValidSid(root[4..])
            ? root[4..]
            : throw new ArgumentException($"reyestr root'i yaroqsiz: {root}");
        // Hive yuklanmagan bo'lsa `HKU\<SID>` yaratib qo'yilmaydi.
        using var loaded = Registry.Users.OpenSubKey(sid);
        return loaded != null ? (Registry.Users, $@"{sid}\{key}") : throw new IOException($"{root} hive'i yuklanmagan");
    }

    // Boot identifikatori Go bilan bir xil (`lock.json` ikkalasida ham o'qiladi): Windows har boot'da oshiradigan `BootId`,
    // u o'qilmasa boot payti daqiqagacha yaxlitlangan.
    public static string BootId(long uptimeMs, long wallMs)
    {
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters");
            if (key?.GetValue("BootId") is int id) return "reg:" + unchecked((uint)id).ToString(CultureInfo.InvariantCulture);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException) { }
        return "t:" + ((wallMs - uptimeMs + 30_000) / 60_000 * 60).ToString(CultureInfo.InvariantCulture);
    }
}
