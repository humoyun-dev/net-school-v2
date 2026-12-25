using System.Runtime.ExceptionServices;

namespace NetSchool.Device;

// Yozuv saqlash muddati (ADR 0030 qo'shimchasi, A05): 7 kundan oshgan fayllar o'chiriladi (bo'lak boshlanganidan, yaxlit video oxirgi lahzasidan), so'ng jami
// chaqiruvchi bergan hajmdan oshsa eng eskilari. Eng yangi yaxlit video hajm uchun o'chirilmaydi: u bugun yozilayotgan kun bo'lishi mumkin.
// XAVFSIZLIK: SYSTEM xizmati bu funksiyani faqat o'zi egalik qiladigan (SYSTEM/BA, himoyalangan DACL, `RecordingDirs` tekshirgan) arxiv
// papkasiga chaqiradi. O'quvchi yoza oladigan papkaga (eski Companion papkalari) SYSTEM hech qachon tegmaydi: yo'l tekshiruvi faqat oxirgi
// komponentni qamraydi, qolgan yo'ldagi junction/object-manager havolasi SYSTEM'ni boshqa faylga yo'naltira oladi. Eski papkalarni o'quvchi
// sessiyasidagi UI o'quvchi huquqi bilan tozalaydi (`LegacyRecordingCleanup`); bu yerda esa havolalar baribir kuzatilmaydi.
public static partial class RecordingRetention
{
    private static bool IsLink(FileSystemInfo info) => (info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget != null;

    private static DirectoryInfo? RealDirectory(string path)
    {
        var dir = new DirectoryInfo(path);
        return dir.Exists && !IsLink(dir) ? dir : null;
    }

    // Barcha arxivlar uchun yosh va hajm chegarasi umumiy. Yo'qolgan fayl hisoblanmaydi. Boshqa xato bo'lsa qolganlari tozalanib,
    // birinchi xato oxirida qaytariladi (ExceptionDispatchInfo). Qaytadi: o'chirilgan fayllar soni.
    public static int Prune(IEnumerable<string> dirs, long nowMs, TimeSpan maxAge, long maxBytes)
    {
        var files = new List<(DirectoryInfo Dir, FileInfo File, long StartedAt)>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var bytes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        var gone = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Exception? first = null;
        long total = 0;
        void Fail(Exception e)
        {
            if (e is FileNotFoundException or DirectoryNotFoundException) return;
            first ??= e;
        }

        foreach (var input in dirs)
        {
            if (string.IsNullOrEmpty(input)) continue; // Bo'sh yo'l joriy papkani anglatmasin.
            var path = Path.GetFullPath(input);
            try
            {
                if (RealDirectory(path) is not { } dir || !seen.Add(path)) continue;
                bytes[path] = 0;
                foreach (var file in dir.EnumerateFiles())
                {
                    if (!RecordedAt(file, out var startedAt) || IsLink(file)) continue;
                    files.Add((dir, file, startedAt));
                    bytes[path] += file.Length;
                    total += file.Length;
                }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Fail(e); }
        }

        var newest = files.Where(f => RecordingVideo.IsName(f.File.Name)).OrderBy(f => f.StartedAt).LastOrDefault().File;
        var removed = 0;
        foreach (var (dir, file, startedAt) in files.OrderBy(f => f.StartedAt))
        {
            if (startedAt >= nowMs - (long)maxAge.TotalMilliseconds && (total <= maxBytes || file == newest)) break;
            var key = dir.FullName;
            if (gone.Contains(key)) continue;
            try
            {
                // Papka havolaga almashgan bo'lsa shu arxiv hisobdan chiqadi: boshqa joydagi fayl o'chirilmaydi.
                dir.Refresh();
                if (IsLink(dir))
                {
                    total -= bytes[key];
                    gone.Add(key);
                    continue;
                }
                file.Refresh();
                if (!file.Exists || IsLink(file)) continue;
                var size = file.Length;
                file.Delete();
                removed++;
                total -= size;
                bytes[key] -= size;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // O'chmay qolgan fayl hajmi hisobda qoladi.
                Fail(e);
            }
        }
        if (first != null) ExceptionDispatchInfo.Capture(first).Throw();
        return removed;
    }

    // Muddat sanaladigan soat. Yozuv vaqti hub soatida, kompyuter sanasi esa oldinda bo'lishi mumkin: fayl faqat ikkala soat bo'yicha ham eski bo'lsa
    // o'chadi. Hub vaqti hali noma'lum bo'lsa birinchi ikki o'tishda 0 (muddat qoidasi yurmaydi, hajm qoidasi yuradi), keyin kompyuter soati:
    // ro'yxatdan chiqarilgan kompyuterda yozuvlar abadiy qolmasin.
    public static Func<long> Clock(Func<long?> hub, Func<long> wall)
    {
        var blind = 0;
        return () => hub() is { } time ? Math.Min(time, wall()) : blind++ < 2 ? 0 : wall();
    }

    // Bo'lak vaqti nomida; yaxlit videoniki (`RecordingVideo`) faylning o'zgargan vaqti: oxirgi bo'lak tugagan payt qo'yiladi. Yarim yozilgan `.part` niki ham.
    private static bool RecordedAt(FileInfo file, out long at)
    {
        at = 0;
        if (RecordingVideo.IsName(file.Name) || file.Extension == ".part")
        {
            at = new DateTimeOffset(file.LastWriteTimeUtc).ToUnixTimeMilliseconds();
            return true;
        }
        var m = RecordingSpool.SegmentName().Match(file.Name);
        return m.Success && long.TryParse(m.Groups[1].Value, out at);
    }

    // Papkaga (arxiv yoki spool) ruxsat etilgan hajm: `free` (diskdagi bo'sh joy) va papkaning o'zi egallagan joydan zaxira ayriladi.
    public static long Limit(long free, long used, long min = RecordingLimits.ArchiveMaxBytes) =>
        Math.Clamp(free + used - RecordingLimits.DiskReserveBytes, min, RecordingLimits.VideoMaxBytes);

    // Yuborilmagan bo'laklar arxivdagi (hubga yuborilgan) videolardan muhimroq: arxiv joyi ham ularga hisoblanadi, soatlik tozalash arxivni qisqartiradi.
    public static long SpoolLimit(RecordingSpool spool, long? free = null) =>
        Limit(free ?? Free(spool.SpoolDir), spool.TotalBytes() + Size(RecordingVideo.Folders(spool.ArchiveDir)), RecordingLimits.SpoolMinBytes);

    public static long Size(IEnumerable<string> folders) => folders.Sum(d => new DirectoryInfo(d).EnumerateFiles().Sum(f => f.Length));

    // Bo'sh joy noma'lum bo'lsa 0: eng kichik chegara.
    public static long Free(string dir)
    {
        try { return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(dir))!).AvailableFreeSpace; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return 0; }
    }
}

// Ishga tushganda va keyin har soatda: yozuv papkasi hamon ishonchli ekani qayta tekshiriladi (`spool.Verify`), qolib ketgan `.part` fayllar
// tozalanadi va xizmatning O'Z arxivi yaxlit videoga ulanadi va (alohida hisob: 7 kun, `RecordingRetention.Limit`) tozalanadi. O'quvchi yoza oladigan eski Companion papkalariga tegilmaydi:
// ularni o'quvchi sessiyasidagi UI tozalaydi. Agent (profil) holatiga bog'liq emas. Xatolar faqat qisqa kod bilan `log` ga yoziladi.
// `leftovers`: yozuv boshqa diskka o'tgach eskisida qolgan papkalar, hozir ishonchlilari (`RecordingPaths.Leftovers`).
public sealed class RecordingMaintenance(RecordingSpool spool, Func<long>? now = null, Action<string>? log = null, Action<bool>? trust = null, Func<long>? free = null,
    Func<string[]>? leftovers = null) : IDisposable
{
    private readonly CancellationTokenSource _stop = new();
    private readonly Lock _gate = new();
    private bool _running, _ran;
    private Task _loop = Task.CompletedTask;

    public static readonly TimeSpan Every = TimeSpan.FromHours(1);
    // Birinchi o'tishda agent hali hubga ulanmagan: hub vaqti kelgach muddat qoidasi bir soat kutmasin.
    public static readonly TimeSpan Second = TimeSpan.FromMinutes(10);
    // Yozish davom etayotgan `.part` ni o'chirib qo'ymaslik uchun: ishga tushgandagi birinchi o'tishdan keyin shuncha eskisi.
    public static readonly TimeSpan StaleTemp = TimeSpan.FromMinutes(10);

    // Bitta tozalash; ichma-ich chaqiruv bo'lmaydi (sekin disk keyingisini to'plamaydi). Qaytadi: false - allaqachon ishlayapti.
    public bool RunOnce()
    {
        lock (_gate)
        {
            if (_running) return false;
            _running = true;
        }
        try
        {
            // Zanjir ishonchsiz bo'lib qolsa spool ajratiladi (`trust(false)`: yozuv boshlanmaydi, yangi bo'lak qabul qilinmaydi) va hech narsa
            // tozalanmaydi; ishonch tiklansa qayta ulanadi.
            try
            {
                spool.Verify();
                trust?.Invoke(true);
            }
            catch (Exception e)
            {
                trust?.Invoke(false);
                log?.Invoke($"recording: maintenance failed ({e.GetType().Name})");
                return true;
            }
            // Qolgan ishlar bir-biriga bog'liq emas: biri yiqilsa (masalan, upload-tmp o'qilmaydi) boshqalari baribir bajariladi.
            try
            {
                // Birinchi o'tishda (xizmat endi ishga tushdi, yozuvchi yo'q) hamma qolgan `.part` o'chiriladi.
                spool.CleanTemp(_ran ? StaleTemp : TimeSpan.Zero);
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: temp cleanup failed ({e.GetType().Name})");
            }
            _ran = true;
            var at = now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            try
            {
                if (spool.Join() is > 0 and var unreadable) log?.Invoke($"recording: {unreadable} archived pieces unreadable, not joined");
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: join failed ({e.GetType().Name})");
            }
            try
            {
                var folders = RecordingVideo.Folders(spool.ArchiveDir);
                var archived = RecordingRetention.Size(folders);
                RecordingRetention.Prune(folders, at, RecordingLimits.ArchiveMaxAge, RecordingRetention.Limit(free?.Invoke() ?? RecordingRetention.Free(spool.ArchiveDir), archived));
                RemoveEmpty(folders);
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: archive prune failed ({e.GetType().Name})");
            }
            try
            {
                // Faqat muddat bo'yicha va alohida: eski diskdagi hajm hozirgi arxiv hisobiga kirsa bugungi videolarni o'chirtirardi.
                if (leftovers != null)
                {
                    List<string> old = [.. leftovers().SelectMany(RecordingVideo.Folders)];
                    RecordingRetention.Prune(old, at, RecordingLimits.ArchiveMaxAge, long.MaxValue);
                    RemoveEmpty(old);
                }
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: old disk prune failed ({e.GetType().Name})");
            }
            return true;
        }
        finally
        {
            lock (_gate) _running = false;
        }
    }

    // Videolari o'chgan sana papkalari. Shu payt yangi video yaratilayotgan bo'lsa bo'lak arxivda qolib, keyingi ulanishda qayta uriniladi.
    private static void RemoveEmpty(IEnumerable<string> folders)
    {
        foreach (var day in folders.Where(d => Path.GetFileName(Path.GetDirectoryName(d)) is "darslar" or "imtihonlar"))
            if (!Directory.EnumerateFileSystemEntries(day).Any()) Directory.Delete(day);
    }

    public void Start() => _loop = Task.Run(async () =>
    {
        using var timer = new PeriodicTimer(Every);
        try
        {
            RunOnce();
            await Task.Delay(Second, _stop.Token);
            do RunOnce();
            while (await timer.WaitForNextTickAsync(_stop.Token));
        }
        catch (OperationCanceledException) { }
    });

    public void Dispose()
    {
        _stop.Cancel();
        try { _loop.Wait(TimeSpan.FromSeconds(5)); }
        catch (AggregateException) { }
        _stop.Dispose();
    }
}
