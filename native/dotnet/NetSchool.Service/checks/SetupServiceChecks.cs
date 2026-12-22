using System.Runtime.Versioning;
using System.Security.Principal;
using NetSchool.Device.Helper;
using NetSchool.Service;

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
        var host = new UninstallHost(missing, dir);
        host.StopService();
        host.StartService();
        Check.True(true, "qayd etilmagan xizmat: to'xtatish va ishga tushirish xato emas");
        Check.Throws<InvalidOperationException>(() => new SetupSystem(missing, dir).EnsureServiceAsync(false).GetAwaiter().GetResult(), "MSI o'rnatilmagan: xizmat sozlanmaydi");
        host.WriteResult("x");
        Check.True(!Directory.Exists(dir), "katalog yo'q: natija uchun yaratilmaydi");
        Check.Eq(Failures(host), "", "helper katalogi yo'q: hamma qadam o'tadi (qaytaradigan narsa yo'q)");
        Check.True(!Directory.Exists(dir), "katalog yaratilmaydi");

        // O'quvchi yoki texnik qo'lda yaratgan (ishonchsiz) `helper`: jurnaliga ishonilmaydi, o'chirishni ham to'smaydi.
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "policy-journal.json"), "buzuq");
        var said = new StringWriter();
        try
        {
            var error = Console.Error;
            Console.SetError(said);
            try { Check.Eq(Failures(host), "", "ishonchsiz helper o'chirishni to'smaydi"); }
            finally { Console.SetError(error); }
            var aside = Directory.GetDirectories(Path.GetDirectoryName(dir)!, Path.GetFileName(dir) + ".untrusted-*");
            Check.True(aside.Length == 1 && File.Exists(Path.Combine(aside[0], "policy-journal.json")) && !File.Exists(Path.Combine(dir, "policy-journal.json")),
                "u chetga olinadi, jurnali ishlatilmaydi");
            Check.True(said.ToString().Contains("ishonchsiz"), "bu haqda aytiladi");
        }
        finally
        {
            foreach (var left in Directory.GetDirectories(Path.GetDirectoryName(dir)!, Path.GetFileName(dir) + "*")) Directory.Delete(left, true);
        }
        if (PipeChecks.IsWine) FailedRestore(dir);

        var hives = new UserHives();
        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User!.Value;
        Check.True(hives.Loaded(sid) && !hives.Loaded("S-1-5-21-9-9-9-9999"), "yuklangan hive aniqlanadi");
        Check.True(!hives.Exists("S-1-5-21-9-9-9-9999") && hives.Profile("S-1-5-21-9-9-9-9999") == null, "ProfileList'da yo'q SID: profil yo'q");
    }
}
