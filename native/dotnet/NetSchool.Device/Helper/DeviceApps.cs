using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace NetSchool.Device.Helper;

// Kompyuterdagi dastur, contracts `deviceAppSchema`. Works: Program Files'da, taqiq paytida ham ishlaydi. Publisher null: imzosi
// yo'q, ruxsat berib bo'lmaydi. Fayl yo'li yuborilmaydi (unda foydalanuvchi nomi bor).
public sealed record DeviceApp(string Name, bool Works, string? Publisher = null, string? Product = null);

public sealed record DeviceAppsBody(IReadOnlyList<DeviceApp> Apps);

// Topilgan dastur fayli. Stamp (hajm va o'zgargan vaqt) o'zgarmasa imzosi qayta o'qilmaydi.
public sealed record AppFile(string Name, string Path, string Stamp);

public sealed record AppSignature(string Path, string Publisher, string Product);

public interface IInstalledApps
{
    IReadOnlyList<AppFile> Find();
    // AppLocker ko'radigan imzo satrlari (sekin: har fayl o'qiladi). Aniqlab bo'lmagan fayl natijada yo'q.
    IReadOnlyList<AppSignature> Signatures(IReadOnlyList<string> paths, CancellationToken stop);
}

public interface IAppsHub
{
    Task AppsAsync(byte[] body);
}

// Topilganlardan panel ro'yxati. Yo'llar Windows ko'rinishida, `Path` ishlatilmaydi: tekshiruvlar Mac'da ham yuradi.
public static class AppList
{
    // Contracts `MAX_DEVICE_APPS`; hub tanasi 64 KiB.
    private const int MaxApps = 200, MaxBody = 60_000, MaxName = 80;
    // shortcut: bitta kompyuterdan ko'pi bilan shuncha faylning imzosi o'qiladi; ko'prog'i chiqsa chegarani oshiring.
    private const int MaxProbe = 80;
    // .NET Trim uni qoldiradi, hub (JS trim) olib tashlaydi: faqat shundan iborat nom butun ro'yxatni rad ettirardi.
    private const char Bom = '\uFEFF';

    // `works` — ro'yxatsiz ham ishlaydiganlar, `probe` — imzosi o'qiladiganlar. Avval kelgan nom qoladi (yorliq Uninstall'dan oldin).
    public static (List<string> Works, List<AppFile> Probe) Split(IEnumerable<AppFile> files, IReadOnlyList<string> programFiles, IReadOnlyList<string> skip)
    {
        var (works, probe, seen) = (new List<string>(), new List<AppFile>(), new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        foreach (var file in files)
        {
            if (Name(file.Name) is not { } name || !seen.Add(file.Path) || skip.Any(root => Under(file.Path, root))) continue;
            // unins000.exe, uninstall.exe: dastur emas, uning o'chirgichi. shortcut: Squirrel dasturlari (Discord, Slack) yorlig'i yangilagichga
            // ko'rsatadi, uning imzosi dasturning o'zini ochmaydi: ular ro'yxatda yo'q, qo'lda qo'shiladi. Kerak bo'lsa app-* papkasi o'qiladi.
            var exe = file.Path[(file.Path.LastIndexOf('\\') + 1)..];
            // O'rnatgich nusxasi (Python kabi foydalanuvchi o'rnatgani AppData'da turadi).
            if (file.Path.Contains(@"\Package Cache\", StringComparison.OrdinalIgnoreCase)) continue;
            if (exe.StartsWith("unins", StringComparison.OrdinalIgnoreCase) || exe.Equals("Update.exe", StringComparison.OrdinalIgnoreCase)) continue;
            if (programFiles.Any(root => Under(file.Path, root))) works.Add(name);
            else if (probe.Count < MaxProbe && file.Path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) probe.Add(file with { Name = name });
        }
        return (works, probe);
    }

    // Ruxsat berish mumkin bo'lganlar oldinda: sig'masa oxiridan tashlanadi.
    public static byte[] Body(IEnumerable<string> works, IEnumerable<AppFile> probe, IReadOnlyDictionary<string, AppSignature> signatures)
    {
        var (signed, unsigned) = (new List<DeviceApp>(), new List<DeviceApp>());
        foreach (var file in probe)
        {
            if (!signatures.TryGetValue(file.Path, out var s)) continue;
            // Mahsulot nomi bo'sh yoki satri qoidaga sig'maydigan imzo ham ruxsat uchun yaramaydi.
            if (AppLockerRules.Valid(new(file.Name, s.Publisher, s.Product)) && !(s.Publisher + s.Product).Contains(Bom)) signed.Add(new(file.Name, false, s.Publisher, s.Product));
            else unsigned.Add(new(file.Name, false));
        }
        var apps = signed.DistinctBy(a => (a.Publisher!.ToUpperInvariant(), a.Product!.ToUpperInvariant()))
            .Concat(unsigned.DistinctBy(a => a.Name.ToUpperInvariant()))
            .Concat(works.DistinctBy(n => n.ToUpperInvariant()).Select(n => new DeviceApp(n, true)))
            .Take(MaxApps).ToList();
        while (true)
        {
            var body = JsonSerializer.SerializeToUtf8Bytes(new DeviceAppsBody(apps), DeviceJson.Default.DeviceAppsBody);
            if (body.Length <= MaxBody) return body;
            apps.RemoveRange(apps.Count * 9 / 10, apps.Count - apps.Count * 9 / 10);
        }
    }

    // `DisplayIcon` ("C:\X\x.exe",0) yoki u yo'q/Windows papkasida bo'lsa `InstallLocation`.
    public static string? UninstallPath(string? icon, string? location, string windows)
    {
        var path = (icon ?? "").Trim();
        var comma = path.LastIndexOf(',');
        if (comma > 0 && int.TryParse(path[(comma + 1)..].Trim(), out _)) path = path[..comma];
        path = path.Trim().Trim('"');
        if (!IsLocal(path) || Under(path, windows)) path = (location ?? "").Trim().Trim('"');
        return IsLocal(path) ? path : null;
    }

    // Faqat "X:\...": SYSTEM nomidan `\\server\...` ochilsa kompyuter hisobi begona serverga kirishga urinardi.
    public static bool IsLocal(string path) => path.Length > 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] == '\\';

    // Yorliq (.lnk, MS-SHLLINK) ko'rsatgan mahalliy fayl. null: tarmoq, Windows qobig'i obyekti yoki buzuq fayl.
    public static string? ShortcutTarget(ReadOnlySpan<byte> raw, Encoding ansi)
    {
        static int Int(ReadOnlySpan<byte> s, int at) => checked((int)BinaryPrimitives.ReadUInt32LittleEndian(s[at..]));
        try
        {
            if (Int(raw, 0) != 0x4C) return null;
            var flags = Int(raw, 0x14);
            if ((flags & 2) == 0) return null; // HasLinkInfo
            var at = 0x4C;
            if ((flags & 1) != 0) at += 2 + BinaryPrimitives.ReadUInt16LittleEndian(raw[at..]); // HasLinkTargetIDList
            var info = raw.Slice(at, Int(raw, at));
            if ((Int(info, 8) & 1) == 0) return null; // VolumeIDAndLocalBasePath
            var path = Int(info, 4) >= 0x24
                ? Wide(info[Int(info, 0x1C)..]) + Wide(info[Int(info, 0x20)..])
                : Narrow(info[Int(info, 0x10)..], ansi) + Narrow(info[Int(info, 0x18)..], ansi);
            return IsLocal(path) ? path : null;
        }
        catch (Exception e) when (e is ArgumentException or OverflowException) { return null; }

        static string Narrow(ReadOnlySpan<byte> s, Encoding ansi) => ansi.GetString(s[..s.IndexOf((byte)0)]);
        static string Wide(ReadOnlySpan<byte> s)
        {
            var length = 0;
            while (BinaryPrimitives.ReadUInt16LittleEndian(s[length..]) != 0) length += 2;
            return Encoding.Unicode.GetString(s[..length]);
        }
    }

    private static bool Under(string path, string root) =>
        root.Length > 0 && path.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);

    private static string? Name(string raw)
    {
        var name = new string(raw.Where(c => !char.IsControl(c) && c != Bom).ToArray()).Trim();
        if (name.Length > MaxName) name = name[..(char.IsHighSurrogate(name[MaxName - 1]) ? MaxName - 1 : MaxName)].Trim();
        return name.Length == 0 ? null : name;
    }
}

// Ro'yxatni fonda yig'adi va faqat o'zgarganda yuboradi. `Step` va `Stop` bitta oqimdan, HelperLoop'ni kuttirmaydi.
public sealed class AppsAgent(IAppsHub hub, IInstalledApps system, IReadOnlyList<string> programFiles, IReadOnlyList<string> skip, Action<string>? log = null)
{
    private const long ScanMs = 15 * 60_000, RetryMs = 60_000;
    // Sekin diskda bitta og'ir bo'lak butun ro'yxatni to'xtatib qo'ymasin.
    private const int Batch = 8;

    private readonly CancellationTokenSource _stop = new();
    // Faqat fondagi ish o'qiydi va yozadi (u bir vaqtda bitta).
    private Dictionary<(string Path, string Stamp), AppSignature?> _known = [];
    private byte[] _sent = [];
    private bool _sending;
    private string? _unread;
    private Task? _job;
    private long _next;

    internal Task? Running => _job;

    public void Step(long now)
    {
        if (_job is { } job)
        {
            if (!job.IsCompleted) return;
            _job = null;
            if (_unread is { } unread) log?.Invoke($"dasturlar imzosi o'qilmadi: {unread}");
            if (!job.IsCompletedSuccessfully)
            {
                // Hub javob bermadi: tez qayta uriniladi. Yig'ish yiqilgan bo'lsa keyingi navbat kutiladi.
                if (_sending) _next = now + RetryMs;
                log?.Invoke($"dasturlar ro'yxati yuborilmadi: {job.Exception?.InnerException?.Message}");
            }
        }
        if (now < _next || _stop.IsCancellationRequested) return;
        _next = now + ScanMs;
        _job = Task.Run(RunAsync);
    }

    public void Stop() => _stop.Cancel();

    private async Task RunAsync()
    {
        (_sending, _unread) = (false, null);
        var (works, probe) = AppList.Split(system.Find(), programFiles, skip);
        var read = new List<AppSignature>();
        foreach (var paths in probe.Where(f => !_known.ContainsKey((f.Path, f.Stamp))).Select(f => f.Path).Chunk(Batch))
        {
            try { read.AddRange(system.Signatures(paths, _stop.Token)); }
            catch (Exception e) when (!_stop.IsCancellationRequested) { _unread = e.Message; }
        }
        // O'qilmagani ham eslab qolinadi (null): fayl o'zgarmaguncha yoki xizmat qayta ishga tushmaguncha qayta urinilmaydi.
        _known = probe.ToDictionary(f => (f.Path, f.Stamp), f => _known.TryGetValue((f.Path, f.Stamp), out var old)
            ? old : read.FirstOrDefault(s => string.Equals(s.Path, f.Path, StringComparison.OrdinalIgnoreCase)));
        var body = AppList.Body(works, probe, _known.Values.OfType<AppSignature>().ToDictionary(s => s.Path, StringComparer.OrdinalIgnoreCase));
        if (body.AsSpan().SequenceEqual(_sent)) return;
        _sending = true;
        try { await hub.AppsAsync(body); }
        // Eski hub bu so'rovni bilmaydi: xato emas, keyingi yig'ishda yana uriniladi.
        catch (HubException e) when (e.Status == 404) { return; }
        _sent = body;
    }
}
