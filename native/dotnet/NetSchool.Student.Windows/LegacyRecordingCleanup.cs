using NetSchool.Device;

namespace NetSchool.Student.Windows;

// Eski Companion (Electron) ning shu foydalanuvchi profilidagi yozuv papkalari (`%APPDATA%\netschool-companion\recordings-{spool,archive}`):
// 7 kundan eski va 2 GiB dan ortiq bo'laklar o'chiriladi. Bu ish SYSTEM xizmatida emas, o'quvchi sessiyasidagi UI da, o'quvchining o'z huquqi bilan
// bajariladi: papkani o'quvchi boshqaradi (junction, object-manager havolasi), SYSTEM unga tegsa o'quvchi boshqa faylni o'chirtira olardi. Bu yerda esa
// eng ko'pi bilan o'quvchining o'z fayli o'chadi. Hech qanday bayt xizmatga yuborilmaydi; yuborilmagan eski bo'laklar yuklanmaydi (qabul qilingan yo'qotish).
// D: dagi eski papkalar (`D:\NetSchool\yozuvlar\<nom>-<hex>`) bu yerda ham, xizmatda ham tegilmaydi.
// TODO(Task 18): o'rnatuvchi `D:\NetSchool` daraxtini qayta egallaydi va eski yozuvlarni tozalaydi.
internal static class LegacyRecordingCleanup
{
    internal static readonly TimeSpan Every = TimeSpan.FromHours(1);

    // Qaytadi: o'chirilgan fayllar soni (xato bo'lsa 0: tozalash hech qachon UI ni yiqitmaydi).
    internal static int Run(string roaming, long nowMs)
    {
        try
        {
            var root = Path.Combine(roaming, "netschool-companion");
            return RecordingRetention.Prune([Path.Combine(root, "recordings-spool"), Path.Combine(root, "recordings-archive")], nowMs,
                RecordingLimits.ArchiveMaxAge, RecordingLimits.ArchiveMaxBytes);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return 0;
        }
    }
}
