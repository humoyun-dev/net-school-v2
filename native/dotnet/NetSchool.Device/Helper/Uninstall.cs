namespace NetSchool.Device.Helper;

// Kirmagan foydalanuvchilarning hive'lari. Faqat o'chirishda: xizmat hive yuklamaydi (drift tsikli kirganda qaytaradi).
public interface IUserHives
{
    bool Loaded(string sid);
    // NTUSER.DAT yo'li; null — profil yo'q. Noaniqlik (`.bak`, fayl yetmadi) istisno: jurnal qoladi.
    string? Profile(string sid);
    // Dispose hive'ni tushiradi (tushmasa istisno).
    IDisposable Load(string sid, string ntuserDat);
}

// HKLM `ProfileList` porti.
public interface IProfileList
{
    bool Exists(string key);
    // Ochilgan, mutlaq `ProfileImagePath`; null — kalit yo'q.
    string? ImagePath(string key);
    // Fayl yo'q yoki yo'l yetmasa istisno.
    void Stat(string path);
}

public static class UserProfiles
{
    // Go `install/profile.go`: profil yo'q faqat `ProfileList` kaliti ham, `<SID>.bak` ham yo'q bo'lsa.
    public static string? Resolve(IProfileList list, string sid)
    {
        if (list.Exists(sid + ".bak"))
            throw new IOException($@"ProfileList\{sid}.bak bor (vaqtinchalik yoki buzuq profil): profil tiklangach qayta urining");
        if (list.ImagePath(sid) is not { } directory) return null;
        var path = Path.Combine(directory, "NTUSER.DAT");
        try { list.Stat(path); }
        catch (Exception e) { throw new IOException($"{path} tekshirilmadi (profil yo'q deb olinmaydi): {e.Message}", e); }
        return path;
    }
}

// `uninstall` buyrug'ining Windows qismi (sinovda soxta).
public interface IUninstallHost
{
    // MDM bridge faqat SYSTEM'ga ishlaydi: o'chirish faqat Windows Installer (yoki SYSTEM) nomidan.
    bool IsLocalSystem();
    // Go `NetSchoolHelper` qaydi; null — so'rov xato berdi.
    bool? HelperRegistered();
    // Xizmat to'xtaguncha kutadi; to'xtamasa istisno.
    void StopService();
    void StartService();
    // Qaytarish qadamlari (xizmat to'xtagandan keyin yig'iladi).
    IReadOnlyList<(string Name, Func<Task> Restore)> Steps();
    void WriteResult(string text);
    void Report(string message, bool failed);
}

// O'chirishda hech qanday cheklov qolmasin (Go `install.Uninstall` + `restoreLeftovers`). Faqat o'zimizning jurnallardagi
// (va bizning ParentID ostidagi) yozuvlar qaytariladi: boshqa mahsulot sozlamalariga tegilmaydi.
public static class Uninstall
{
    public static IReadOnlyList<(string Name, Func<Task> Restore)> Steps(string directory, IRegistry registry, IUserHives hives,
        IKeyboardFilter filter, IBrowserRegistry browser, IAppLockerSystem appLocker, IClock clock, Action<string> say)
    {
        string At(string name) => Path.Combine(directory, name);
        Func<Task> Now(Action action) => () =>
        {
            action();
            return Task.CompletedTask;
        };
        return
        [
            ("bloklash siyosati", Now(() => RestoreLock(new PolicyJournal(registry, At("policy-journal.json")), hives))),
            ("oboi qulfi", Now(() => new WallpaperLock(registry, directory).UnlockForUninstall(hives, say))),
            ("Ctrl+Alt+Del", async () =>
            {
                var cad = new CadGuard(filter, At("cad-journal.json"));
                if (!cad.Pending) return;
                using var limit = new CancellationTokenSource(TimeSpan.FromMinutes(2));
                await cad.RetryAsync(limit.Token);
                if (cad.Pending) throw new IOException(cad.Reason);
            }),
            ("brauzer siyosati", Now(() =>
            {
                var journal = new BrowserJournal(browser, At("browser-journal.json"));
                if (!journal.Exists) return;
                journal.Restore();
                journal.Forget();
            })),
            ("AppLocker", Now(() => new AppBlock(appLocker, At("applocker-journal.json"), At("appx-snapshot.json"), clock, say).RestoreForUninstall())),
        ];
    }

    // Bloklash paytida chiqib ketgan foydalanuvchining qiymatlari uning yuklanmagan hive'ida: yuklab qaytariladi.
    // Go helper'dan o'tishda ham (`Cutover`) shu ishlatiladi.
    public static void RestoreLock(PolicyJournal journal, IUserHives hives)
    {
        if (!journal.Pending) return;
        var loaded = new List<IDisposable>();
        var errors = new List<string>();
        try
        {
            foreach (var sid in journal.Load().Select(e => e.Sid).Where(s => s.Length > 0).Distinct().ToList())
                // Bitta profil aniqlanmasa ham qolganlar (HKLM va boshqa foydalanuvchilar) qaytariladi; u jurnalda qoladi.
                try
                {
                    if (hives.Loaded(sid)) continue;
                    if (hives.Profile(sid) is { } file) loaded.Add(hives.Load(sid, file));
                    // Profil o'chirilgan: qaytaradigan hive ham yo'q.
                    else journal.Save([.. journal.Load().Where(e => e.Sid != sid)]);
                }
                catch (Exception e) { errors.Add($"SID {sid}: {e.Message}"); }
            try { journal.Restore(); }
            catch (PolicyException e) { errors.Add(e.Message); }
        }
        finally
        {
            foreach (var hive in loaded)
                try { hive.Dispose(); }
                catch (Exception e) { errors.Add($"hive yuklanganicha qoldi, kompyuterni qayta ishga tushiring: {e.Message}"); }
        }
        if (errors.Count > 0) throw new PolicyException(string.Join("; ", errors));
    }

    // 0 — cheklov qolmadi (yoki ular Go helper'niki). 1 — qaytmadi: o'chirish bekor bo'lsin (MSI amali xato qaytaradi) va
    // xizmat qayta ishga tushsin, kompyuter qulflangan holda boshqaruvsiz qolmasin. Natija har holda yoziladi.
    public static async Task<int> RunAsync(IUninstallHost host)
    {
        int Finish(int code, string text)
        {
            try { host.WriteResult(text); }
            catch (Exception e) { host.Report($"natija fayli yozilmadi: {e.Message}", true); }
            host.Report(text, code != 0);
            return code;
        }

        if (!host.IsLocalSystem())
            return Finish(1, "NetSchool o'chirish: XATO. LocalSystem hisobi talab qilinadi, hech narsa o'zgartirilmadi: paketni Sozlamalar > Ilovalar yoki `msiexec /x` bilan o'chiring.");

        switch (host.HelperRegistered())
        {
            case true:
                return Finish(0, "NetSchool o'chirish: o'tkazildi. NetSchoolHelper (Go helper) qayd etilgan, cheklovlar uniki: hech narsa o'zgartirilmadi.");
            case null:
                return Finish(1, "NetSchool o'chirish: XATO. NetSchoolHelper holati aniqlanmadi: hech narsa o'zgartirilmadi.");
        }

        var failed = new List<string>();
        try
        {
            host.StopService();
            foreach (var (name, restore) in host.Steps())
                try { await restore(); }
                catch (Exception e) { failed.Add($"{name}: {e.Message}"); }
        }
        catch (Exception e) { failed.Add(e.Message); }
        if (failed.Count == 0) return Finish(0, "NetSchool o'chirish: ok. Jurnallardagi cheklovlar qaytarildi, xizmat to'xtatildi.");

        var code = Finish(1, "NetSchool o'chirish: XATO, cheklovlar qaytmadi:\n- " + string.Join("\n- ", failed) +
            "\nO'chirish bekor qilinadi va xizmat qayta ishga tushiriladi. Sababni bartaraf etib, qayta o'chiring.");
        try { host.StartService(); }
        catch (Exception e) { host.Report($"NetSchoolStudent qayta ishga tushmadi: {e.Message}. Kompyuterni qayta yuklang.", true); }
        return code;
    }
}
