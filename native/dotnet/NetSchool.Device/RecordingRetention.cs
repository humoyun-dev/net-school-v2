using System.Runtime.ExceptionServices;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Eski Companion (Electron) yozuv papkalari: spool (yuborilmagan WebM) va 7 kunlik arxiv.
public sealed record LegacyDirs(IReadOnlyList<string> Spools, IReadOnlyList<string> Archives);

// Yozuv saqlash muddati (ADR 0030 qo'shimchasi, A05): boshlanganiga 7 kundan oshgan bo'laklar o'chiriladi, so'ng jami 2 GiB dan oshsa eng eskilari.
// Electron olib tashlangach ham o'quvchi yozuvlari 7 kundan ortiq qolmaydi. O'quvchi yoza oladigan papkalar kirish deb hisoblanadi:
// havolalar (symlink/junction) kuzatilmaydi, faqat bizning nomdagi oddiy fayllar tegiladi.
// shortcut: .NET da dastak orqali o'chirish yo'q: tekshiruv va o'chirish orasida papka havolaga almashtirilsa, faqat bizning nomdagi
// (`<son>_<son>_<son>_<id>.mp4|webm`) fayl o'chishi mumkin. Ota papka (D:\NetSchool\yozuvlar) ishonchli bo'lgach (Task 18) yopiladi.
public static partial class RecordingRetention
{
    [GeneratedRegex("^[A-Za-z0-9_-]{1,40}-[0-9a-f]{12}$")]
    private static partial Regex PerUserFolder();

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

    // Eski Companion spool'idagi yuborilmagan bo'laklarni xizmat spool'iga ko'chiradi (keyin oddiy yuklovchi hubga beradi).
    // Faqat bizning nomdagi, havola bo'lmagan, 1..32 MiB, video sarlavhali oddiy fayllar; qolgani joyida qoladi (retention muddati o'tgach o'chadi).
    // Qaytadi: ko'chirilganlar soni.
    public static int Adopt(IEnumerable<string> legacySpools, RecordingSpool spool)
    {
        var adopted = 0;
        foreach (var input in legacySpools)
        {
            if (string.IsNullOrEmpty(input) || RealDirectory(Path.GetFullPath(input)) is not { } dir) continue;
            IEnumerable<FileInfo> candidates;
            try { candidates = dir.EnumerateFiles("*.webm").ToList(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            foreach (var file in candidates)
            {
                try
                {
                    if (!SpoolName(file.Name, out _) || IsLink(file) || file.Length is 0 or > RecordingLimits.MaxSegmentBytes) continue;
                    if (spool.Adopt(file)) adopted++;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
        }
        return adopted;
    }

    // Eski Companion papkalari: har profilning `AppData\Roaming\netschool-companion\recordings-*` va D: ildizining `<nom>-<12 hex>` bolalari.
    // `recordings-dir.txt` o'qilmaydi: uni o'quvchi yozadi va SYSTEM ni boshqa papkaga yo'naltira olardi; D: ildizi to'g'ridan-to'g'ri
    // ko'rib chiqiladi (nom shakli Electron `recording-dir.ts` bilan bir xil). Yo'q ildiz xato emas.
    public static LegacyDirs FindLegacy(string profilesRoot, string recordingRoot)
    {
        var spools = new List<string>();
        var archives = new List<string>();
        void Add(DirectoryInfo owner)
        {
            if (RealDirectory(Path.Combine(owner.FullName, "recordings-spool")) is { } spool) spools.Add(spool.FullName);
            if (RealDirectory(Path.Combine(owner.FullName, "recordings-archive")) is { } archive) archives.Add(archive.FullName);
        }
        try
        {
            if (RealDirectory(profilesRoot) is { } users)
                foreach (var user in users.EnumerateDirectories().Where(d => !IsLink(d)))
                    if (RealDirectory(Path.Combine(user.FullName, "AppData", "Roaming", "netschool-companion")) is { } data) Add(data);
            if (RealDirectory(recordingRoot) is { } root)
                foreach (var folder in root.EnumerateDirectories().Where(d => !IsLink(d) && PerUserFolder().IsMatch(d.Name))) Add(folder);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return new LegacyDirs(spools, archives);
    }
}

// Ishga tushganda va keyin har soatda: eski spool'ni qabul qilish, so'ng barcha arxivlarni tozalash. Agent (profil) holatiga bog'liq emas:
// profil buzilgan bo'lsa ham ishlaydi. Xatolar faqat qisqa sabab kodi bilan `log` ga yoziladi (nom, yo'l yoki bayt emas).
public sealed class RecordingMaintenance(RecordingSpool spool, Func<LegacyDirs> legacy, Func<long>? now = null, Action<string>? log = null) : IDisposable
{
    private readonly CancellationTokenSource _stop = new();
    private readonly Lock _gate = new();
    private bool _running;
    private Task _loop = Task.CompletedTask;

    public static readonly TimeSpan Every = TimeSpan.FromHours(1);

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
            LegacyDirs dirs;
            try
            {
                dirs = legacy();
                RecordingRetention.Adopt(dirs.Spools, spool);
            }
            catch (Exception e)
            {
                log?.Invoke($"recording: legacy spool adopt failed ({e.GetType().Name})");
                dirs = new LegacyDirs([], []);
            }
            try
            {
                RecordingRetention.Prune([spool.ArchiveDir, .. dirs.Archives, .. dirs.Spools], now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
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
