using System.Runtime.ExceptionServices;

namespace NetSchool.Device;

// Yozuv saqlash muddati (ADR 0030 qo'shimchasi, A05): boshlanganiga 7 kundan oshgan bo'laklar o'chiriladi, so'ng jami 2 GiB dan oshsa eng eskilari.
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
                    if (!SpoolName(file.Name, out var startedAt) || IsLink(file)) continue;
                    files.Add((dir, file, startedAt));
                    bytes[path] += file.Length;
                    total += file.Length;
                }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Fail(e); }
        }

        var removed = 0;
        foreach (var (dir, file, startedAt) in files.OrderBy(f => f.StartedAt))
        {
            if (startedAt >= nowMs - (long)maxAge.TotalMilliseconds && total <= maxBytes) break;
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

    private static bool SpoolName(string name, out long startedAt)
    {
        startedAt = 0;
        var m = RecordingSpool.SegmentName().Match(name);
        return m.Success && long.TryParse(m.Groups[1].Value, out startedAt);
    }
}

// Ishga tushganda va keyin har soatda: yozuv papkasi hamon ishonchli ekani qayta tekshiriladi (`spool.Verify`), qolib ketgan `.part` fayllar
// tozalanadi va xizmatning O'Z arxivi (alohida 2 GiB / 7 kun hisobi) tozalanadi. O'quvchi yoza oladigan eski Companion papkalariga tegilmaydi:
// ularni o'quvchi sessiyasidagi UI tozalaydi. Agent (profil) holatiga bog'liq emas. Xatolar faqat qisqa kod bilan `log` ga yoziladi.
public sealed class RecordingMaintenance(RecordingSpool spool, Func<long>? now = null, Action<string>? log = null, Action<bool>? trust = null) : IDisposable
{
    private readonly CancellationTokenSource _stop = new();
    private readonly Lock _gate = new();
    private bool _running, _ran;
    private Task _loop = Task.CompletedTask;

    public static readonly TimeSpan Every = TimeSpan.FromHours(1);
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
            // Qolgan ikki ish bir-biriga bog'liq emas: biri yiqilsa (masalan, upload-tmp o'qilmaydi) ikkinchisi baribir bajariladi.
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
            try
            {
                RecordingRetention.Prune([spool.ArchiveDir], now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    RecordingLimits.ArchiveMaxAge, RecordingLimits.ArchiveMaxBytes);
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: archive prune failed ({e.GetType().Name})");
            }
            return true;
        }
        finally
        {
            lock (_gate) _running = false;
        }
    }

    public void Start() => _loop = Task.Run(async () =>
    {
        using var timer = new PeriodicTimer(Every);
        try
        {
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
