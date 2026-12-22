using System.Text.Json;

namespace NetSchool.Device.Helper;

// Xizmat UI'ga beradigan holat: qulf va maktab rasmi (null — rasm yo'q).
public sealed record WallpaperState(bool Lock, WallpaperImage? Image);

// Path — tekshirilgan fayl; tayyor bo'lmaguncha null (hech qachon qo'yilmaydi).
public sealed record WallpaperTarget(string Sha256, string? Path);

public interface IWallpaperPort
{
    // Joriy oboi fayli ("" — rasm yo'q, rang).
    string Get();
    void Set(string path);
    // Qulflangan oboi nusxasi (fayl yo'qolsa ham qaytarish mumkin bo'lsin). Xato bersa qo'riqchi asl yo'lni qulflaydi.
    string Keep(string path);
    // Explorer va Sozlamalar siyosatni qayta o'qisin (chiqib-kirishsiz).
    void RefreshPolicy();
}

public interface IWallpaperStore
{
    string? Load();
    void Save(string? path);
    // Oxirgi qo'yilgan maktab rasmining sha256'i (qulf o'chiq paytda har rasm bir marta qo'yiladi).
    string? LoadApplied();
    void SaveApplied(string sha256);
}

// Foydalanuvchi katalogidagi holat: `wallpaper-lock.json` ({"path"}) va `wallpaper-image.json` ({"sha256"}).
public sealed class FileWallpaperStore(string directory) : IWallpaperStore
{
    private string Locked => Path.Combine(directory, "wallpaper-lock.json");
    private string Applied => Path.Combine(directory, "wallpaper-image.json");

    public string? Load() => Read(Locked, "path");

    public void Save(string? path)
    {
        if (path == null) HelperFiles.Delete(Locked);
        else Write(Locked, "path", path);
    }

    public string? LoadApplied() => Read(Applied, "sha256");

    public void SaveApplied(string sha256) => Write(Applied, "sha256", sha256);

    // Bu fayllarni o'quvchi o'zgartira oladi (o'rniga katalog, ruxsat olib tashlash, ulkan fayl): har qanday o'qish xatosi — holat yo'q.
    private static string? Read(string file, string name)
    {
        try
        {
            if (HelperFiles.Read(file) is not { } raw) return null;
            using var json = JsonDocument.Parse(raw);
            return json.RootElement.GetProperty(name).GetString();
        }
        catch (Exception) { return null; }
    }

    private void Write(string file, string name, string value)
    {
        Directory.CreateDirectory(directory);
        HelperFiles.Write(file, JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, string> { [name] = value }));
    }
}

// Companion `wallpaper-guard.ts`: Windows'ning NoChangingWallPaper siyosati faqat Sozlamalarni to'sadi, rasmga o'ng tugma
// yoki boshqa dastur oboini baribir almashtiradi. Qoida yoqilganda joriy oboi nusxalanib eslab qolinadi va o'zgarsa
// qaytariladi; o'chsa unutiladi. Maktab rasmi bo'lsa maqsad shu rasm: qulf yoqiq — qulflanadi, o'chiq — har yangi
// sha256'da bir marta qo'yiladi. O'quvchi sessiyasida (UI jarayoni), bitta oqimdan.
public sealed class WallpaperGuard
{
    private readonly IWallpaperPort _port;
    private readonly IWallpaperStore _store;
    private readonly Action<string>? _log;
    private string? _locked, _applied;
    // Set()dan keyin Windows qaytaradigan yo'l qulflangandan farq qilishi mumkin (masalan TranscodedWallpaper).
    private List<string> _ours = [];
    private bool _on;

    public WallpaperGuard(IWallpaperPort port, IWallpaperStore store, Action<string>? log = null)
    {
        (_port, _store, _log) = (port, store, log);
        _locked = store.Load();
        _applied = store.LoadApplied();
        if (_locked != null) _ours = [_locked];
    }

    public void Tick(bool on, WallpaperTarget? image = null)
    {
        try { Check(on, image); }
        catch (Exception e) { _log?.Invoke($"oboi qo'riqchisi: {e.Message}"); }
    }

    private static bool Same(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    // Diskka yozib bo'lmasa (o'quvchi fayl o'rniga katalog qo'ygan) qulf xotiradagi holat bilan ishlayveradi.
    private void Persist(Action write)
    {
        try { write(); }
        catch (Exception e) { _log?.Invoke($"oboi qo'riqchisi: holat saqlanmadi: {e.Message}"); }
    }

    private void MarkApplied(string sha256)
    {
        if (_applied == sha256) return;
        _applied = sha256;
        Persist(() => _store.SaveApplied(sha256));
    }

    private void Check(bool on, WallpaperTarget? image)
    {
        var target = image?.Path;
        if (!on)
        {
            if (_locked != null) Persist(() => _store.Save(null));
            (_locked, _ours, _on) = (null, [], false);
            if (image != null && target != null && _applied != image.Sha256)
            {
                _port.Set(target);
                MarkApplied(image.Sha256);
            }
            return;
        }
        if (!_on)
        {
            _on = true;
            _port.RefreshPolicy();
        }
        // Rasm hali yuklanmoqda: eski oboini qulflab yubormaymiz (tayyor bo'lgach rasm qulflanadi).
        if (image != null && target == null && _locked == null) return;
        var current = _port.Get();
        if (target != null && _locked != target)
        {
            (_locked, _ours) = (target, [target]);
            Persist(() => _store.Save(target));
        }
        else if (_locked == null)
        {
            var kept = current;
            if (current.Length > 0)
                try { kept = _port.Keep(current); }
                catch (Exception e) { _log?.Invoke($"oboi qo'riqchisi: nusxa olinmadi: {e.Message}"); }
            _locked = kept;
            _ours = [kept, current];
            Persist(() => _store.Save(kept));
            return;
        }
        if (!_ours.Any(p => Same(p, current)))
        {
            _port.Set(_locked!);
            var after = _port.Get();
            // Qaytmagan bo'lsa o'quvchining oboisi "bizniki" deb olinmaydi: keyingi tick yana urinadi.
            if (Same(after, current)) throw new IOException($"oboi qaytmadi: {current}");
            if (!_ours.Any(p => Same(p, after))) _ours.Add(after);
        }
        if (image != null && target != null) MarkApplied(image.Sha256);
    }
}

// Xizmat holatni yuborgach har `Tick`'da (2 s) tekshiradi. Holat kelmaguncha hech narsa qilinmaydi, xizmat uzilsa oxirgisi
// qoladi: xabar yo'qligi "qulf o'chirildi" degani emas. `imageDirectory` — xizmat rasm yozadigan umumiy katalog.
public sealed class WallpaperWatch(WallpaperGuard guard, string imageDirectory)
{
    private volatile WallpaperState? _state;
    private string _verified = "";

    public void Update(WallpaperState state) => _state = state;

    public void Tick()
    {
        if (_state is not { } state) return;
        guard.Tick(state.Lock, Target(state.Image));
    }

    private WallpaperTarget? Target(WallpaperImage? image)
    {
        if (image is not { Valid: true }) return null;
        var path = Path.Combine(imageDirectory, image.FileName);
        // SHA-256 har rasm uchun bir marta; fayl yo'qolsa qayta.
        var ready = _verified == image.Sha256 ? File.Exists(path) : WallpaperImage.Matches(path, image.Sha256);
        _verified = ready ? image.Sha256 : "";
        return new WallpaperTarget(image.Sha256, ready ? path : null);
    }
}
