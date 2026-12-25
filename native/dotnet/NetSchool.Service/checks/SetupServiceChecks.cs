using System.Runtime.Versioning;
using System.Security.Principal;
using NetSchool.Device.Helper;
using NetSchool.Service;
using NetSchool.Setup;

// Task 17: o'rnatish va o'chirishning Windows qismi.
internal static class SetupServiceChecks
{
    public static void RunPortable()
    {
        var commands = ProcessSecurity.ServiceCommands("NetSchoolStudent");
        Check.Eq(string.Join(" | ", commands.Select(c => string.Join(' ', c))),
            "config NetSchoolStudent obj= LocalSystem start= auto | " +
            $"sdset NetSchoolStudent {ProcessSecurity.ServiceSddl} | " +
            "failure NetSchoolStudent reset= 86400 actions= restart/1000/restart/1000/restart/5000 | " +
            "failureflag NetSchoolStudent 1", "xizmat: SYSTEM, avtomatik, DACL, recovery 1/1/5 s");
    }

    [SupportedOSPlatform("windows")]
    private static string Failures(UninstallHost host)
    {
        var failed = new List<string>();
        foreach (var (name, restore) in host.Steps())
            try { restore().GetAwaiter().GetResult(); }
            catch (Exception e) { failed.Add($"{name}: {e.Message}"); }
        return string.Join("; ", failed);
    }

    // `<tmp>\NetSchool-…\helper`: ichida buzuq lock jurnali (ishlatilsa qadam yiqiladi) va boshqa fayl.
    private static (string Parent, string Helper) Planted()
    {
        var parent = Path.Combine(Path.GetTempPath(), "netschool-parent-" + Guid.NewGuid().ToString("N"));
        var helper = Directory.CreateDirectory(Path.Combine(parent, "helper")).FullName;
        File.WriteAllText(Path.Combine(helper, "policy-journal.json"), "buzuq");
        return (parent, helper);
    }

    private static bool Intact(string parent, string helper) =>
        Directory.GetFileSystemEntries(parent).SequenceEqual([helper]) &&
        Directory.GetFileSystemEntries(helper).SequenceEqual([Path.Combine(helper, "policy-journal.json")]);

    [SupportedOSPlatform("windows")]
    private static string Said(Action action)
    {
        var said = new StringWriter();
        var error = Console.Error;
        Console.SetError(said);
        try { action(); }
        finally { Console.SetError(error); }
        return said.ToString();
    }

    // Ota katalog ishonchli emas (yoki havola): `helper` ga SYSTEM nomidan tegilmaydi — u boshqa joydagi katalog bo'lishi mumkin —
    // lekin o'chirish to'silmaydi. `helper` ning o'zi "ishonchli" ko'rinsa ham.
    [SupportedOSPlatform("windows")]
    private static void UntrustedParent()
    {
        foreach (var helperLooksTrusted in new[] { false, true })
        {
            var (parent, helper) = Planted();
            try
            {
                var host = new UninstallHost("NetSchoolCheckYoq", helper, helperLooksTrusted ? path => path == helper : null);
                var said = Said(() => Check.Eq(Failures(host), "", $"ishonchsiz ota: o'chirish to'silmaydi, jurnal ishlatilmaydi (helper ishonchli={helperLooksTrusted})"));
                host.WriteResult("x");
                Check.True(Intact(parent, helper), "helper qayta nomlanmaydi, o'chirilmaydi va unga yozilmaydi");
                Check.True(said.Contains("tegilmadi"), "bu haqda aytiladi");
            }
            finally { Directory.Delete(parent, true); }
        }
    }

    // Ota katalog ishonchli, `helper` emas: chetga olinadi, jurnaliga ishonilmaydi.
    [SupportedOSPlatform("windows")]
    private static void TrustedParent()
    {
        var (parent, helper) = Planted();
        try
        {
            var host = new UninstallHost("NetSchoolCheckYoq", helper, path => path == parent);
            var said = Said(() => Check.Eq(Failures(host), "", "ishonchsiz helper o'chirishni to'smaydi"));
            var aside = Directory.GetDirectories(parent, "helper.untrusted-*");
            Check.True(aside.Length == 1 && File.Exists(Path.Combine(aside[0], "policy-journal.json")) && !File.Exists(Path.Combine(helper, "policy-journal.json")),
                "u chetga olinadi, jurnali ishlatilmaydi");
            Check.True(said.Contains("chetga olindi"), "chetga olingani aytiladi");
        }
        finally { Directory.Delete(parent, true); }
    }

    [SupportedOSPlatform("windows")]
    private static void SealAndRoot()
    {
        var parent = Directory.CreateTempSubdirectory("netschool-seal-").FullName;
        try
        {
            var file = Path.Combine(parent, "file");
            File.WriteAllText(file, "x");
            // Qayta nomlash bilan yopish orasida hard link qo'yilsa, boshqa joydagi fayl SYSTEM/Administrators ga qulflanmasin.
            Check.True(!DataDir.Seal(file), "fayl yopilmaydi");
            Check.True(DataDir.Seal(Directory.CreateDirectory(Path.Combine(parent, "dir")).FullName), "katalog yopiladi");
            // Setup.exe preflight: `NetSchool` nomli FAYL ham ishonchsiz (aks holda bir qadamli o'rnatish 6 bilan to'xtardi).
            Check.True(RootTrust.Untrusted(file), "NetSchool o'rnidagi fayl ishonchsiz");
            Check.True(!RootTrust.Untrusted(Path.Combine(parent, "yoq")), "yo'q katalog: ishonchsiz emas");
        }
        finally { Directory.Delete(parent, true); }
    }

    // `--junction <katalog>`: `<katalog>\link` — `<katalog>\target` ga junction (Windows'da `mklink /J`, Wine'da `ln -s`),
    // `target\helper` ichida `keep` fayli. SYSTEM o'chirishi havola orqali boshqa joydagi `helper` ga tegmasin.
    [SupportedOSPlatform("windows")]
    public static void RunJunction(string root)
    {
        var (link, target) = (Path.Combine(root, "link"), Path.Combine(root, "target"));
        Check.True(File.GetAttributes(link).HasFlag(FileAttributes.ReparsePoint), "link reparse point");
        Check.True(!DataDir.IsTrusted(link) && RootTrust.Untrusted(link), "havola ishonchsiz");
        var host = new UninstallHost("NetSchoolCheckYoq", Path.Combine(link, "helper"));
        Check.Eq(Failures(host), "", "o'chirish to'silmaydi");
        Check.True(Directory.GetFileSystemEntries(target).SequenceEqual([Path.Combine(target, "helper")]) &&
            File.Exists(Path.Combine(target, "helper", "keep")), "havola nishonidagi helper joyida");
    }

    // Faqat Wine (System32 ga sinov fayli yoziladi): MDM fayli bor, lekin Wine'ning PowerShell stub'i hech narsa qaytarmaydi, ya'ni
    // qaytarib bo'lmaydigan cheklov. Haqiqiy `UninstallHost` va orkestr: 1 va sabab. Faqat hisob tekshiruvi soxta (Wine'da SYSTEM yo'q).
    [SupportedOSPlatform("windows")]
    private static void FailedRestore(string dir)
    {
        var mdm = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "AppLocker", "MDM");
        var file = Path.Combine(mdm, "netschool-check");
        Directory.CreateDirectory(mdm);
        File.WriteAllText(file, "x");
        var said = new StringWriter();
        var error = Console.Error;
        Console.SetError(said);
        int code;
        try { code = Uninstall.RunAsync(new AsSystem(new UninstallHost("NetSchoolCheckYoq", dir))).GetAwaiter().GetResult(); }
        finally
        {
            Console.SetError(error);
            File.Delete(file);
        }
        Check.True(code == 1 && said.ToString().Contains("cheklovlar qaytmadi") && said.ToString().Contains("AppLocker:"), "qaytmagan cheklov: 1 va sababi");
    }

    [SupportedOSPlatform("windows")]
    private sealed class AsSystem(UninstallHost host) : IUninstallHost
    {
        public bool IsLocalSystem() => true;
        public bool? HelperRegistered() => host.HelperRegistered();
        public void StopService() => host.StopService();
        public void StartService() => host.StartService();
        public IReadOnlyList<(string Name, Func<Task> Restore)> Steps() => host.Steps();
        public void WriteResult(string text) => host.WriteResult(text);
        public void Report(string message, bool failed) => host.Report(message, failed);
    }

    // Wine/Windows: haqiqiy SCM, reyestr va ProfileList (hech narsa o'zgartirilmaydi).
    [SupportedOSPlatform("windows")]
    public static void RunWindows()
    {
        const string missing = "NetSchoolCheckYoq";
        var dir = Path.Combine(Path.GetTempPath(), "netschool-uninstall-" + Guid.NewGuid().ToString("N"));
        // Oldindan yaratilgan ishonchsiz ildiz (bu yerda: meros DACL'li; Wine'da har katalog): chetga olinadi, o'rniga bo'sh yangisi.
        var root = Path.Combine(Path.GetTempPath(), "netschool-root-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        File.WriteAllText(Path.Combine(root, "planted"), "x");
        try
        {
            new SetupSystem(missing, root).SecureDataRoot();
            var aside = Directory.GetDirectories(Path.GetDirectoryName(root)!, Path.GetFileName(root) + ".untrusted-*");
            Check.True(aside.Length == 1 && File.Exists(Path.Combine(aside[0], "planted")) && Directory.Exists(root) &&
                !Directory.EnumerateFileSystemEntries(root).Any(), "ishonchsiz ildiz chetga olinadi, o'rniga yangisi");
        }
        finally
        {
            foreach (var left in Directory.GetDirectories(Path.GetDirectoryName(root)!, Path.GetFileName(root) + "*")) Directory.Delete(left, true);
        }
        Check.True(DataDir.EnsureRoot(root) == null && Directory.Exists(root), "yo'q ildiz yaratiladi");
        Directory.Delete(root);
        // Token a'zolikni tekshirish uchun nusxalanadi (DuplicateTokenEx): faqat Query bilan ochilgan dastak "Access denied" beradi.
        using (var me = WindowsIdentity.GetCurrent())
            Check.Eq(new SetupSystem(missing, dir).IsAdmin(), new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator), "administrator tekshiruvi ishlaydi");
        // Kompyuter nomini haqiqatan o'zgartiradi: faqat bir martalik Wine prefiksida.
        if (PipeChecks.IsWine)
        {
            var system = new SetupSystem(missing, dir);
            var name = Environment.MachineName;
            Check.True(system.PendingName() == null, "nom o'zgarmagan: qayta yoqish kerak emas");
            system.RenameComputer(name.ToLowerInvariant());
            Check.True(system.PendingName() == null, "hozirgi nom yozildi: hech narsa o'zgarmaydi");
            system.RenameComputer("LAB404-02");
            Check.True(system.PendingName() == "LAB404-02", "yangi nom: Windows qayta yonishi kutiladi");
            system.RenameComputer(name);
            Check.True(system.PendingName() == null, "fikridan qaytdi: avvalgi nom qoladi");
        }
        var host = new UninstallHost(missing, dir);
        host.StopService();
        host.StartService();
        Check.True(true, "qayd etilmagan xizmat: to'xtatish va ishga tushirish xato emas");
        Check.Throws<InvalidOperationException>(() => new SetupSystem(missing, dir).EnsureServiceAsync(false).GetAwaiter().GetResult(), "MSI o'rnatilmagan: xizmat sozlanmaydi");
        host.WriteResult("x");
        Check.True(!Directory.Exists(dir), "katalog yo'q: natija uchun yaratilmaydi");
        Check.Eq(Failures(host), "", "helper katalogi yo'q: hamma qadam o'tadi (qaytaradigan narsa yo'q)");
        Check.True(!Directory.Exists(dir), "katalog yaratilmaydi");

        UntrustedParent();
        TrustedParent();
        SealAndRoot();
        if (PipeChecks.IsWine) FailedRestore(dir);

        var hives = new UserHives();
        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User!.Value;
        Check.True(hives.Loaded(sid) && !hives.Loaded("S-1-5-21-9-9-9-9999"), "yuklangan hive aniqlanadi");
        Check.True(!hives.Exists("S-1-5-21-9-9-9-9999") && hives.Profile("S-1-5-21-9-9-9-9999") == null, "ProfileList'da yo'q SID: profil yo'q");
    }
}
