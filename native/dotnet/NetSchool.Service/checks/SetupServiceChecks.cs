using System.Runtime.Versioning;
using System.Security.Principal;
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

    // Wine/Windows: haqiqiy SCM, reyestr va ProfileList (hech narsa o'zgartirilmaydi).
    [SupportedOSPlatform("windows")]
    public static void RunWindows()
    {
        const string missing = "NetSchoolCheckYoq";
        // Token a'zolikni tekshirish uchun nusxalanadi (DuplicateTokenEx): faqat Query bilan ochilgan dastak "Access denied" beradi.
        using (var me = WindowsIdentity.GetCurrent())
            Check.Eq(new SetupSystem(missing).IsAdmin(), new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator), "administrator tekshiruvi ishlaydi");
        var dir = Path.Combine(Path.GetTempPath(), "netschool-uninstall-" + Guid.NewGuid().ToString("N"));
        var host = new UninstallHost(missing, dir);
        host.StopService();
        host.StartService();
        Check.True(true, "qayd etilmagan xizmat: to'xtatish va ishga tushirish xato emas");
        Check.Throws<InvalidOperationException>(() => new SetupSystem(missing).EnsureServiceAsync(false).GetAwaiter().GetResult(), "MSI o'rnatilmagan: xizmat sozlanmaydi");
        host.WriteResult("x");
        Check.True(!Directory.Exists(dir), "katalog yo'q: natija uchun yaratilmaydi");
        // MDM yozuvi va katalog yo'q kompyuterda qadam ham yo'q (hech narsa qo'llanmagan).
        Check.Eq(host.Steps().Count, 0, "helper katalogi yo'q: qaytaradigan narsa yo'q");
        Directory.CreateDirectory(dir);
        try
        {
            // Oddiy (merosli DACL'li) katalogdagi jurnal SYSTEM nomidan ishlatilmaydi.
            Check.Throws<UnauthorizedAccessException>(() => host.Steps(), "ishonchsiz katalog rad etiladi");
        }
        finally { Directory.Delete(dir, true); }

        var hives = new UserHives();
        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User!.Value;
        Check.True(hives.Loaded(sid) && !hives.Loaded("S-1-5-21-9-9-9-9999"), "yuklangan hive aniqlanadi");
        Check.True(!hives.Exists("S-1-5-21-9-9-9-9999") && hives.Profile("S-1-5-21-9-9-9-9999") == null, "ProfileList'da yo'q SID: profil yo'q");
    }
}
