using System.Text.Json;

namespace NetSchool.Device.Helper;

// `os.*` bo'limi.
public sealed record OsRules(bool StandardUser, bool BlockAppInstall, bool LockWallpaper, IReadOnlyList<AllowedApp> AllowedApps);

// Konsolga kirgan foydalanuvchi va u Administrators a'zosimi.
public sealed record ConsoleUser(string Sid, string Name, bool Admin);

// Oboi qulfi: foydalanuvchi hive'i bo'yicha.
public interface IWallpaperLock
{
    // true: chaqiruvgacha qulf to'liq emas edi.
    bool Lock(string sid);
    void UnlockAll();
}

// Go `osrules.wallpaper`: har SID uchun alohida `wallpaper-<SID>.json` jurnali (helper katalogida, Go formatida).
public sealed class WallpaperLock(IRegistry registry, string directory) : IWallpaperLock
{
    public bool Lock(string sid)
    {
        if (!PolicyJournal.IsValidSid(sid)) throw new PolicyException("foydalanuvchi SID'i yaroqsiz");
        var journal = PolicyJournal.Wallpaper(registry, Path.Combine(directory, $"wallpaper-{sid}.json"));
        bool before;
        // O'qish xatosi bu yerda hisobga olinmaydi: Apply va keyingi tekshiruv uni qaytaradi.
        try { before = journal.Applied(sid); }
        catch (Exception) { before = false; }
        journal.Apply(sid);
        if (!journal.Applied(sid)) throw new PolicyException("oboi qulfi yozilgandan keyin tekshiruvdan o'tmadi");
        return !before;
    }

    private string[] Journals()
    {
        try { return Directory.GetFiles(directory, "wallpaper-*.json"); }
        catch (DirectoryNotFoundException) when (!File.Exists(directory)) { return []; }
    }

    // Hamma jurnal qaytariladi; qaytmagani (masalan, hive yuklanmagan) qoladi va xato beriladi.
    public void UnlockAll()
    {
        var errors = new List<string>();
        foreach (var path in Journals())
            try { PolicyJournal.Wallpaper(registry, path).Restore(); }
            catch (Exception e) { errors.Add(e.Message); }
        if (errors.Count > 0) throw new PolicyException(string.Join("; ", errors));
    }

    // Go `UnlockForUninstall`: xizmatdan farqli, kirmagan foydalanuvchining hive'i ham yuklanadi (keyin ochadigan yo'q).
    // O'chirilgan profilning jurnali tashlanadi va aytiladi.
    public void UnlockForUninstall(IUserHives hives, Action<string> say)
    {
        var errors = new List<string>();
        var pending = new List<string>();
        foreach (var path in Journals())
        {
            var sid = Path.GetFileNameWithoutExtension(path)["wallpaper-".Length..];
            if (!PolicyJournal.IsValidSid(sid))
            {
                errors.Add($"{Path.GetFileName(path)}: fayl nomidagi SID yaroqsiz");
                continue;
            }
            var journal = PolicyJournal.Wallpaper(registry, path);
            IDisposable? loaded = null;
            var readable = false;
            try
            {
                // Buzuq jurnal uchun hive yuklanmaydi va u profil yo'q deb o'chirilmaydi.
                journal.Load();
                readable = true;
                if (!hives.Loaded(sid))
                {
                    if (hives.Profile(sid) is not { } file)
                    {
                        File.Delete(path);
                        say($"SID {sid} profili topilmadi: oboi qulfi jurnali o'chirildi");
                        continue;
                    }
                    loaded = hives.Load(sid, file);
                }
                journal.Restore();
            }
            catch (Exception e)
            {
                errors.Add($"SID {sid}: {e.Message}");
                if (readable) pending.Add(sid);
            }
            finally
            {
                try { loaded?.Dispose(); }
                catch (Exception e) { errors.Add($"SID {sid} hive'i yuklanganicha qoldi, kompyuterni qayta ishga tushiring: {e.Message}"); }
            }
        }
        if (pending.Count > 0)
            errors.Add($"oboi qulfi qaytmagan SID'lar: {string.Join(", ", pending)}. O'sha foydalanuvchi sifatida tizimga kiring va " +
                "uning sessiyasi ochiq turganda o'chirishni administrator huquqi bilan qayta ishga tushiring");
        if (errors.Count > 0) throw new PolicyException(string.Join("; ", errors));
    }
}

// Go `osrules.Engine`: har yoqilgan qoidaga rost natija (amalda bo'lmagan qoida hech qachon `applied` emas). Holat
// (`os-state.json`, Go formatida) hech kim kirmagan paytdagi oxirgi tekshirilgan natija uchun. Bitta oqimdan.
public sealed class OsEngine(IAppBlock? appBlock, IWallpaperLock? wallpaper, string statePath, Action<string>? log = null)
{
    private const string StandardUser = "os.standardUser", BlockAppInstall = "os.blockAppInstall", LockWallpaper = "os.lockWallpaper";

    private ConsoleUser? _console;
    private RuleResult? _wallpaper;
    // Oxirgi konsol foydalanuvchisining admin holati aniqlanmagan: oldingisining natijasi kuchda emas.
    private bool _unverified, _loaded, _lifted;
    private byte[]? _saved;

    // Oxirgi qo'llashda dastur taqiqi natijasi hali tekshirilmoqda: receipt yuborilmaydi.
    public bool Pending { get; private set; }

    public void ClearPending() => Pending = false;

    // console null — hozir hech kim kirmagan. Repaired — portlar qayta yozgan (drift tuzatilgan) kalitlar.
    public (Dictionary<string, RuleResult> Rules, List<string> Repaired) Apply(OsRules rules, ConsoleUser? console, bool suspended)
    {
        Load();
        if (console != null) (_console, _unverified) = (console, false);
        var verdict = _unverified ? RuleResult.Failed("detect_failed")
            : _console == null ? RuleResult.Failed("no_user_yet")
            : _console.Admin ? RuleResult.Failed("user_is_admin")
            : RuleResult.Applied;
        return ApplyRules(rules, console, verdict, suspended);
    }

    // Admin holati aniqlanmadi: foydalanuvchi hive'iga tegilmaydi, mashina darajasidagi taqiq baribir qo'llanadi.
    public (Dictionary<string, RuleResult> Rules, List<string> Repaired) DetectFailed(string sid, OsRules rules, bool suspended)
    {
        Load();
        if (_console?.Sid != sid) (_console, _wallpaper, _unverified) = (null, null, true);
        return ApplyRules(rules, null, RuleResult.Failed("detect_failed"), suspended);
    }

    private (Dictionary<string, RuleResult>, List<string>) ApplyRules(OsRules r, ConsoleUser? console, RuleResult user, bool suspended)
    {
        Pending = false;
        var rules = new Dictionary<string, RuleResult>(StringComparer.Ordinal);
        var repaired = new List<string>();
        if (r.StandardUser) rules[StandardUser] = user;

        if (appBlock == null)
        {
            if (r.BlockAppInstall) rules[BlockAppInstall] = RuleResult.Unsupported;
        }
        else if (!r.BlockAppInstall) Log("dastur taqiqini qaytarish", appBlock.Restore());
        else if (suspended)
        {
            _lifted = true;
            rules[BlockAppInstall] = RuleResult.Failed("suspended");
            if (appBlock.Suspend() is { } error)
            {
                Log("dastur taqiqini olib turish", error);
                rules[BlockAppInstall] = RuleResult.Failed("apply_failed");
            }
        }
        else if (appBlock.Apply(r.AllowedApps) is not { } applied) Pending = true;
        else
        {
            if (applied.Result.State == "applied")
            {
                // Istisno tugagandan keyingi qayta yozish drift emas. Taqiq administratorlarga ham amal qiladi: konsol
                // foydalanuvchisi kimligi natijani o'zgartirmaydi.
                if (applied.Changed && !_lifted) repaired.Add(BlockAppInstall);
                _lifted = false;
            }
            rules[BlockAppInstall] = applied.Result;
        }

        // Oboi qulfi administratorga ham yoziladi: admin hisobda ham to'siqsiz ishlasin, u olib tashlasa drift tsikli qaytaradi.
        var wall = user.Code == "user_is_admin" ? RuleResult.Applied : user;
        if (wallpaper == null)
        {
            if (r.LockWallpaper) rules[LockWallpaper] = RuleResult.Unsupported;
        }
        else if (!r.LockWallpaper)
        {
            try { wallpaper.UnlockAll(); }
            catch (Exception e) { Log("oboi qulfini qaytarish", e.Message); }
            _wallpaper = null;
        }
        else if (console == null)
            rules[LockWallpaper] = wall.State != "applied" ? wall : _wallpaper ?? RuleResult.Failed("no_user_yet");
        else
        {
            var result = wall;
            try
            {
                if (wallpaper.Lock(console.Sid)) repaired.Add(LockWallpaper);
            }
            catch (Exception e)
            {
                Log("oboi qulfi", e.Message);
                result = RuleResult.Failed("apply_failed");
            }
            rules[LockWallpaper] = _wallpaper = result;
        }

        Save();
        return (rules, repaired);
    }

    // Bir marta o'qiladi. O'qish yiqilsa keyin qayta uriniladi (shungacha yozilmaydi); buzuq fayl bo'sh holat.
    private void Load()
    {
        if (_loaded) return;
        byte[]? raw;
        try { raw = HelperFiles.Read(statePath); }
        catch (Exception e)
        {
            Log("os holati o'qilmadi", e.Message);
            return;
        }
        _loaded = true;
        if (raw == null) return;
        try
        {
            using var json = JsonDocument.Parse(raw);
            var root = json.RootElement;
            var console = root.TryGetProperty("console", out var c) && c.ValueKind == JsonValueKind.Object
                ? new ConsoleUser(c.GetProperty("sid").GetString()!, c.GetProperty("name").GetString() ?? "", c.GetProperty("admin").GetBoolean())
                : null;
            var wall = root.TryGetProperty("wallpaper", out var w) && w.ValueKind == JsonValueKind.Object
                ? new RuleResult(w.GetProperty("state").GetString()!, w.TryGetProperty("code", out var code) ? code.GetString() : null)
                : null;
            var unverified = root.TryGetProperty("unverified", out var u) && u.GetBoolean();
            // O'qish yiqilgan paytda yig'ilgan yangiroq qiymatlar ustun.
            if (_console == null && !_unverified) (_console, _wallpaper, _unverified) = (console, wall, unverified);
            _saved = raw;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            Log("os holati buzuq", e.Message);
        }
    }

    private void Save()
    {
        if (!_loaded) return;
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            if (_console is { } c)
            {
                json.WriteStartObject("console");
                json.WriteString("sid", c.Sid);
                json.WriteString("name", c.Name);
                json.WriteBoolean("admin", c.Admin);
                json.WriteEndObject();
            }
            if (_wallpaper is { } w)
            {
                json.WriteStartObject("wallpaper");
                json.WriteString("state", w.State);
                if (w.Code != null) json.WriteString("code", w.Code);
                json.WriteEndObject();
            }
            if (_unverified) json.WriteBoolean("unverified", true);
            json.WriteEndObject();
        }
        var bytes = buffer.ToArray();
        if (_saved != null && bytes.AsSpan().SequenceEqual(_saved)) return;
        try
        {
            HelperFiles.Write(statePath, bytes);
            _saved = bytes;
        }
        catch (Exception e) { Log("os holati saqlanmadi", e.Message); }
    }

    private void Log(string what, string? error)
    {
        if (error != null) log?.Invoke($"{what}: {error}");
    }
}
