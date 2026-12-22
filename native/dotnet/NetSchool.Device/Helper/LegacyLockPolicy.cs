namespace NetSchool.Device.Helper;

// Electron Companion bloklash siyosati (`lock-policy.ts`): o'z jurnali o'quvchi profilida edi, SYSTEM uni o'qimaydi.
// U qulaganda qolgan qiymatlar Vazifalar menejerini va chiqishni yopib turadi. Faqat u yozadigan qiymat (1) o'chiriladi;
// guruh siyosati qo'ygan bo'lsa, keyingi yangilanishda qaytadi.
public static class LegacyLockPolicy
{
    private const string System = @"Software\Microsoft\Windows\CurrentVersion\Policies\System";
    private const string Explorer = @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";

    private static readonly (string Key, string Name)[] Values =
    [
        (System, "DisableTaskMgr"), (System, "DisableLockWorkstation"), (System, "DisableChangePassword"),
        (Explorer, "NoLogoff"), (Explorer, "NoWinKeys"),
    ];

    // Har sid alohida: bittasining hive'i yuklanmasa qolganlari tozalanadi. Xatolar oxirida bitta istisno.
    public static void Clean(IRegistry registry, IUserHives hives, IEnumerable<string> sids)
    {
        var errors = new List<string>();
        foreach (var sid in sids.Where(PolicyJournal.IsValidSid).Distinct(StringComparer.OrdinalIgnoreCase))
            try
            {
                using var loaded = hives.Loaded(sid) ? null : hives.Profile(sid) is { } file ? hives.Load(sid, file) : null;
                if (!hives.Loaded(sid)) continue;
                foreach (var (key, name) in Values)
                    if (registry.Read($@"HKU\{sid}", key, name) == 1) registry.Delete($@"HKU\{sid}", key, name);
            }
            catch (Exception e) { errors.Add($"{sid}: {e.Message}"); }
        if (errors.Count > 0) throw new IOException(string.Join("; ", errors));
    }
}
