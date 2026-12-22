using System.Runtime.Versioning;

namespace NetSchool.Service;

// Yozuv papkalari: `spool` (hubga yuboriladigan), `archive` (hub qabul qilgan bo'laklarning 7 kunlik nusxasi), `upload-tmp` (yarim yozilgan `.part`).
internal sealed record RecordingPaths(string Root, string Spool, string Archive, string UploadTmp, bool OnDDrive);

// Papkalar tanlovi (ADR 0030, egasi qarori 2026-12-20: laboratoriya kompyuterlarida C: to'lgan). D: doimiy lokal NTFS disk bo'lsa
// `D:\NetSchool\yozuvlar\service\{spool,archive,upload-tmp}`, aks holda `%ProgramData%\NetSchool\service\recordings\...`. Hamma papka
// SYSTEM va Administrators'niki (DACL himoyalangan, meros olinmaydi): o'quvchi yozuvni ko'ra yoki o'chira olmaydi.
// D: zanjiridagi biror daraja ishonchsiz bo'lsa (eski Companion `D:\NetSchool\yozuvlar` ni o'quvchi sifatida yaratgan) yoki yaratib bo'lmasa,
// sababi (qisqa kod) jurnalga yoziladi va ProgramData ishlatiladi. Ishonchsiz ildizni egasi o'zgartirmaydi: ichidagi eski yozuvlar
// yo'qolmasin (Task 18 o'rnatuvchisi ildizni qayta egallaydi).
internal static class RecordingDirs
{
    public const string DRoot = @"D:\NetSchool\yozuvlar";

    // `fixedNtfs`: ildiz diski doimiy lokal NTFS ekanligi; `ensureD`: D: ostidagi papkani (butun zanjir bilan) himoyalangan qilib tayyorlaydi;
    // `ensureLocal`: ProgramData ostidagi papkani tayyorlaydi (ota allaqachon tayyor, tartib bilan beriladi). Ikkalasi xatoda istisno.
    public static RecordingPaths Resolve(string programData, string dRoot, Func<string, bool> fixedNtfs, Action<string> ensureD, Action<string> ensureLocal, Action<string> log)
    {
        if (fixedNtfs(dRoot))
        {
            var d = Layout(Path.Combine(dRoot, "service"), onD: true);
            try
            {
                foreach (var dir in new[] { d.Root, d.Spool, d.Archive, d.UploadTmp }) ensureD(dir);
                return d;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                log($"recording: D: folder unavailable, using ProgramData ({e.GetType().Name})");
            }
        }
        var service = Path.Combine(programData, "NetSchool", "service");
        var local = Layout(Path.Combine(service, "recordings"), onD: false);
        foreach (var dir in new[] { service, local.Root, local.Spool, local.Archive, local.UploadTmp }) ensureLocal(dir);
        return local;
    }

    private static RecordingPaths Layout(string root, bool onD) =>
        new(root, Path.Combine(root, "spool"), Path.Combine(root, "archive"), Path.Combine(root, "upload-tmp"), onD);

    // Ishlab chiqarish: D: doimiy NTFS bo'lsa (tarmoq/USB/CD emas), himoya `DataDir` bilan.
    [SupportedOSPlatform("windows")]
    public static RecordingPaths ResolveForService(Action<string> log) => Resolve(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), DRoot,
        root =>
        {
            try { return new DriveInfo(Path.GetPathRoot(root)!) is { IsReady: true, DriveType: DriveType.Fixed, DriveFormat: "NTFS" }; }
            catch (Exception e) when (e is IOException or ArgumentException or UnauthorizedAccessException) { return false; }
        },
        dir => DataDir.EnsureTree(dir),
        dir =>
        {
            if (DataDir.EnsureProtected(dir) is { } aside) log($"recording: untrusted folder moved aside ({Path.GetFileName(aside)})");
        },
        log);
}
