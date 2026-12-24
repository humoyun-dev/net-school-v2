using System.Runtime.Versioning;

namespace NetSchool.Service;

// Yozuv papkalari: `spool` (hubga yuboriladigan), `archive` (dars/kun videolari, 7 kun), `upload-tmp` (yarim yozilgan `.part` va
// ulanayotgan videoning `.moov` nusxasi: usiz tok uzilgan video tiklanmaydi).
// `Verify`: zanjir hamon ishonchli ekanini qayta tekshiradi (har yozish, arxivlash va tozalashdan oldin; ishonchsiz bo'lsa istisno).
// `Leftovers`: yozuv D: ga o'tgan bo'lsa ProgramData'da qolgan papkalar (yo'q bo'lsa bo'sh, zanjir ishonchsiz bo'lsa istisno). Teskarisi yo'q:
// D: ishonchsiz bo'lgani uchun tashlangan bo'lsa SYSTEM undagi hech narsaga tegmaydi.
internal sealed record RecordingPaths(string Root, string Spool, string Archive, string UploadTmp, bool OnDDrive, Action Verify, Func<string[]>? Leftovers = null);

// Hajm ildizi DACL'idagi bitta ruxsat yozuvi (faqat tekshiruv uchun).
internal sealed record RootAce(string Sid, bool Allow, bool AppliesToRoot, bool DeleteChild, bool WriteDac, bool WriteOwner);

// Papkalar tanlovi (ADR 0030, egasi qarori 2026-12-20: laboratoriya kompyuterlarida C: to'lgan). D: doimiy lokal NTFS bo'lsa
// `D:\NetSchool\yozuvlar\service\{spool,archive,upload-tmp}`, aks holda `%ProgramData%\NetSchool\service\recordings\...`. Hamma papka
// SYSTEM va Administrators'niki (DACL himoyalangan, meros olinmaydi): o'quvchi yozuvni ko'ra yoki o'chira olmaydi.
// D: tanlanmaydi (ProgramData ishlatiladi, sabab jurnalda), agar: ildiz (`D:\`) DACL'i administrator/SYSTEM bo'lmagan SID'ga ildizning o'ziga
// o'chirish (DELETE_CHILD), WRITE_DAC yoki WRITE_OWNER bersa (o'quvchi `D:\NetSchool` ni qayta nomlab, o'rniga junction qo'ya oladi va SYSTEM yo'l
// orqali boshqa joyga yozadi); yoki zanjirdagi biror daraja ishonchsiz (eski Companion `D:\NetSchool\yozuvlar` ni o'quvchi sifatida yaratgan:
// ichida eski yozuvlar bor, shuning uchun qayta egallanmaydi); yoki yaratib bo'lmasa. Eski Companion papkalariga SYSTEM hech qachon tegmaydi.
// Go helper'dan o'tishda `D:\NetSchool` va `yozuvlar` ning o'zi qayta egallanadi (`ReownLegacy`). Eski o'quvchi papkalari
// (`<nom>-<12 hex>`) o'z ACL'ida qoladi va o'chirilmaydi: o'quvchi yozishi mumkin bo'lgan daraxtga SYSTEM rekursiv tegmaydi.
internal static class RecordingDirs
{
    public const string DRoot = @"D:\NetSchool\yozuvlar";

    // O'rnatuvchidagi tanlov ("C" yoki "D"). Fayl yo'q bo'lsa avvalgidek: D: yaroqli bo'lsa D:, aks holda C:.
    public static string ChoiceFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "service", "recording-drive");

    public static string? Choice()
    {
        try { return File.ReadAllText(ChoiceFile).Trim(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    private static readonly HashSet<string> Trusted =
    [
        "S-1-5-18", // SYSTEM
        "S-1-5-32-544", // Administrators
        "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", // TrustedInstaller
    ];

    // Ildizning o'ziga ta'sir qiladigan, ishonchsiz SID'ga DELETE_CHILD/WRITE_DAC/WRITE_OWNER beruvchi ruxsat bormi. Meros bo'ladigan-faqat-bolalarga
    // (`InheritOnly`) yozuvlar ildizga tegmaydi. Deny yozuvlari hisobga olinmaydi (konservativ: shubhada ProgramData).
    public static bool RootAllowsStudents(IEnumerable<RootAce> aces) =>
        aces.Any(a => a.Allow && a.AppliesToRoot && !Trusted.Contains(a.Sid) && (a.DeleteChild || a.WriteDac || a.WriteOwner));

    // `fixedNtfs`: ildiz diski doimiy lokal NTFS ekanligi; `ensureD`: D: ostidagi papkani (butun zanjir va ildiz tekshiruvi bilan) tayyorlaydi yoki
    // ishonchsiz bo'lsa istisno beradi (har chaqiruvda qayta tekshiradi); `ensureLocal`: ProgramData ostidagi papkani tayyorlaydi (ota allaqachon
    // tayyor, tartib bilan beriladi); `verifyLocal`: ishonchlimi (yaratmaydi va chetga olmaydi, yozish paytida chaqiriladi).
    public static RecordingPaths Resolve(string programData, string dRoot, Func<string, bool> fixedNtfs, Action<string> ensureD, Action<string> ensureLocal,
        Action<string> verifyLocal, Action<string> log)
    {
        var service = Path.Combine(programData, "NetSchool", "service");
        var local = Layout(Path.Combine(service, "recordings"), onD: false, verifyLocal);
        // Faqat tekshiradi: yaratmaydi, ACL qo'ymaydi, chetga olmaydi. Yuborilmagan bo'lak ham muddatida o'chadi: hub 7 kundan eskisini qabul qilmaydi.
        string[] Leftovers()
        {
            string[] old = [.. new[] { local.Spool, local.Archive, local.UploadTmp }.Where(Directory.Exists)];
            if (old.Length > 0) foreach (var dir in (string[])[Path.GetDirectoryName(service)!, service, local.Root, .. old]) verifyLocal(dir);
            return old;
        }
        if (fixedNtfs(dRoot))
        {
            var d = Layout(Path.Combine(dRoot, "service"), onD: true, ensureD) with { Leftovers = Leftovers };
            try
            {
                foreach (var dir in new[] { d.Root, d.Spool, d.Archive, d.UploadTmp }) ensureD(dir);
                return d;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                log($"recording: D: folder unavailable, using ProgramData ({e.GetType().Name}: {e.Message})");
            }
        }
        foreach (var dir in new[] { service, local.Root, local.Spool, local.Archive, local.UploadTmp }) ensureLocal(dir);
        return local;
    }

    private static RecordingPaths Layout(string root, bool onD, Action<string> check)
    {
        // Win32 xatolari (DataDir.Trust/Open/Create: ruxsat va yo'q-dan boshqa kodlar, parallel yaratishda ALREADY_EXISTS) `IOException` ga o'raladi:
        // iste'molchilar (yuklovchi sikli, quvur seansi) faqat IOException/UnauthorizedAccessException ni kutadi va kutilmagan istisno ularni yiqitmasin.
        void Verify()
        {
            try
            {
                foreach (var dir in new[] { root, Path.Combine(root, "spool"), Path.Combine(root, "archive"), Path.Combine(root, "upload-tmp") }) check(dir);
            }
            catch (System.ComponentModel.Win32Exception e)
            {
                throw new IOException($"yozuv papkasi tekshiruvi: Win32 {e.NativeErrorCode}", e);
            }
        }
        return new(root, Path.Combine(root, "spool"), Path.Combine(root, "archive"), Path.Combine(root, "upload-tmp"), onD, Verify);
    }

    // Eski Companion bu ikki darajani o'quvchi sifatida yaratgan: ular qayta egallanmaguncha .NET D: ga yozmaydi. Faqat
    // shu ikkalasining o'zi (bolalar o'z ACL'ida qoladi), yuqoridan pastga: egallangan ota ostida o'quvchi nomni almashtira
    // olmaydi.
    [SupportedOSPlatform("windows")]
    public static void ReownLegacy(Action<string> log)
    {
        if (!FixedNtfs(DRoot) || !Directory.Exists(DRoot)) return;
        RequireSafeRoot(Path.GetPathRoot(DRoot)!);
        foreach (var level in new[] { Path.GetDirectoryName(DRoot)!, DRoot })
            if (!DataDir.Seal(level)) throw new UnauthorizedAccessException($"{level} qayta egallanmadi (havola yoki katalog emas)");
        log("D: eski yozuv papkasi qayta egallandi; o'quvchi papkalari o'z joyida qoldi");
    }

    // `drive` dan boshqa diskdagi o'z navbatimizda yuborilmagan yozuv qolgan bo'lsa o'sha papka.
    [SupportedOSPlatform("windows")]
    public static string? UnsentOutside(string drive)
    {
        var root = drive == "D" ? Path.Combine(Path.GetDirectoryName(ChoiceFile)!, "recordings") : Path.Combine(DRoot, "service");
        var spool = Path.Combine(root, "spool");
        return (drive == "D" || FixedNtfs(DRoot)) && DataDir.IsTrusted(spool) && Directory.EnumerateFiles(spool).Any() ? spool : null;
    }

    // Administrator o'rnatuvchida D: ni tanladi: o'quvchi (yoki eski Companion) ochgan papkalar qayta egallanadi. null — tayyor, aks holda
    // sabab. `repaired`: D: endi yaroqli bo'ldi, ishlayotgan xizmat hali C: ga yozayotgan bo'lishi mumkin.
    [SupportedOSPlatform("windows")]
    public static string? PrepareD(out bool repaired)
    {
        repaired = false;
        if (!FixedNtfs(DRoot)) return "doimiy NTFS disk emas";
        try
        {
            RequireSafeRoot(Path.GetPathRoot(DRoot)!);
            var service = Path.Combine(DRoot, "service");
            var ready = DataDir.IsTrusted(Path.GetDirectoryName(DRoot)!) && DataDir.IsTrusted(DRoot) && DataDir.IsTrusted(service);
            foreach (var level in new[] { Path.GetDirectoryName(DRoot)!, DRoot })
                if (Directory.Exists(level) && !DataDir.IsTrusted(level) && !DataDir.Seal(level))
                    throw new UnauthorizedAccessException($"{level} qayta egallanmadi (havola yoki katalog emas)");
            DataDir.EnsureTree(DRoot);
            if (DataDir.EnsureProtected(service) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
            repaired = !ready;
            return null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) { return e.Message; }
    }

    // Papka Explorer'da ko'rinmasin (ProgramData'ning o'zi yashirin). Himoya emas: himoyasi DACL.
    [SupportedOSPlatform("windows")]
    private static void Hide(string dir, Action<string> log)
    {
        try { File.SetAttributes(dir, File.GetAttributes(dir) | FileAttributes.Hidden); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { log($"recording: folder not hidden ({e.GetType().Name})"); }
    }

    [SupportedOSPlatform("windows")]
    private static void RequireSafeRoot(string root)
    {
        if (RootAllowsStudents(DataDir.RootAces(root)) || !DataDir.RootOwnerTrusted(root))
            throw new UnauthorizedAccessException("hajm ildizining egasi begona yoki u o'quvchiga o'chirish, DACL yoki egani o'zgartirish huquqini beradi");
    }

    private static bool FixedNtfs(string path)
    {
        try { return new DriveInfo(Path.GetPathRoot(path)!) is { IsReady: true, DriveType: DriveType.Fixed, DriveFormat: "NTFS" }; }
        catch (Exception e) when (e is IOException or ArgumentException or UnauthorizedAccessException) { return false; }
    }

    // Ishlab chiqarish: D: doimiy NTFS bo'lsa (tarmoq/USB/CD emas) va o'rnatuvchida C: tanlanmagan bo'lsa, himoya `DataDir` bilan.
    [SupportedOSPlatform("windows")]
    public static RecordingPaths ResolveForService(Action<string> log)
    {
        void VerifyLocal(string dir)
        {
            if (!DataDir.IsTrusted(dir)) throw new UnauthorizedAccessException("yozuv papkasi ishonchsiz");
        }
        var onlyC = Choice() == "C";
        var paths = Resolve(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), DRoot,
            path => !onlyC && FixedNtfs(path),
            dir =>
            {
                RequireSafeRoot(Path.GetPathRoot(dir)!);
                DataDir.EnsureTree(dir);
            },
            dir =>
            {
                if (DataDir.EnsureProtected(dir) is { } aside) log($"recording: untrusted folder moved aside ({Path.GetFileName(aside)})");
            },
            VerifyLocal, log);
        Hide(paths.OnDDrive ? Path.GetDirectoryName(DRoot)! : paths.Root, log);
        if (!onlyC) return paths;
        // D: dan C: ga o'tilgan: D: dagi o'z videolarimiz ham muddatida o'chadi.
        return paths with
        {
            Leftovers = () =>
            {
                var service = Path.Combine(DRoot, "service");
                string[] old = FixedNtfs(DRoot) ? [.. new[] { "spool", "archive", "upload-tmp" }.Select(name => Path.Combine(service, name)).Where(Directory.Exists)] : [];
                if (old.Length > 0)
                {
                    RequireSafeRoot(Path.GetPathRoot(DRoot)!);
                    foreach (var dir in (string[])[Path.GetDirectoryName(DRoot)!, DRoot, service, .. old]) VerifyLocal(dir);
                }
                return old;
            },
        };
    }
}
