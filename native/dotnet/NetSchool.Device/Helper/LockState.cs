using System.Globalization;
using System.Text.Json;

namespace NetSchool.Device.Helper;

// GET /device/helper/lock-state javobining bloklashga tegishli qismi (qolgan maydonlar keyingi vazifalarda).
// Bazaviy siyosat versiyalari (tashkilot va site; 0 — yo'q).
public sealed record BaselineRevision(long Org, long Site);

public sealed record HelperLockState
{
    public required bool Locked { get; init; }
    public required string? Sequence { get; init; }
    public required long LeaseSeconds { get; init; }
    // Siyosat ishoralari: revision farq qilsa yoki istisno yangi bo'lsa to'liq siyosat olinadi (eski hubda yo'q).
    public BaselineRevision? Baseline { get; init; }
    public string? AppBlockSuspension { get; init; }
    // Faol dars ishorasi: yo'q bo'lsa dars qatlami darhol olib tashlanadi, bir xili lease'ni uzaytiradi.
    public LessonRevision? Lesson { get; init; }
    // Kutilayotgan hisob va dastur amallari (yo'q bo'lsa yoki eski hubda null).
    public string? AccountAction { get; init; }
    public string? SoftwareAction { get; init; }
    // MeshCentral shu kompyuter agentini ko'ryaptimi; null: hub bilmaydi.
    public bool? MeshAgentOnline { get; init; }
}

// `lock.json` (Go `lock.Saved`).
public sealed record SavedLock(string BootId, ulong? Sequence, long DeadlineUptimeMs);

// Helper katalogidagi holat fayllari. `JsonFile` emas: buzilgan fayl "yo'q" deb o'qilmaydi, katalog yaratilmaydi
// (uni ACL bilan xizmat tayyorlaydi) va baytlar Go formatida bo'ladi.
internal static class HelperFiles
{
    public static byte[]? Read(string path)
    {
        try { return File.ReadAllBytes(path); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return null; }
    }

    public static void Write(string path, byte[] bytes)
    {
        var temp = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes);
                stream.Flush(true);
            }
            File.Move(temp, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(temp); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            throw;
        }
    }

    public static void Delete(string path)
    {
        try { File.Delete(path); }
        catch (DirectoryNotFoundException) { }
    }
}

public sealed class LockFile(string path)
{
    // Fayl yo'q: null. Noma'lum maydon, bo'sh bootId, manfiy deadline yoki ortiqcha ma'lumot: InvalidDataException.
    public SavedLock? Load()
    {
        if (HelperFiles.Read(path) is not { } raw) return null;
        try
        {
            using var json = JsonDocument.Parse(raw);
            var (boot, sequence, deadline) = ("", default(ulong?), 0L);
            foreach (var field in json.RootElement.EnumerateObject())
                switch (field.Name)
                {
                    case "bootId": boot = field.Value.GetString() ?? ""; break;
                    case "sequence": sequence = field.Value.ValueKind == JsonValueKind.Null ? null : field.Value.GetUInt64(); break;
                    case "deadlineUptimeMs": deadline = field.Value.GetInt64(); break;
                    default: throw new InvalidDataException("lock.json: noma'lum maydon");
                }
            return boot.Length == 0 || deadline < 0
                ? throw new InvalidDataException("lock.json maydonlari yaroqsiz")
                : new SavedLock(boot, sequence, deadline);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException)
        {
            throw new InvalidDataException("lock.json noto'g'ri", e);
        }
    }

    public void Save(SavedLock saved)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteString("bootId", saved.BootId);
            if (saved.Sequence is { } sequence) json.WriteNumber("sequence", sequence);
            else json.WriteNull("sequence");
            json.WriteNumber("deadlineUptimeMs", saved.DeadlineUptimeMs);
            json.WriteEndObject();
        }
        HelperFiles.Write(path, buffer.ToArray());
    }

    public void Clear() => HelperFiles.Delete(path);
}

// Go `lock.Lock` (Companion `OverlayController` semantikasi, ADR 0009). Hub holati faqat teng yoki yangiroq `sequence` bilan
// qo'llanadi. Locked holat lease qadar turadi va har tasdiqda uzayadi: hub yo'qolsa `Tick` uni tushiradi. Lease faqat uptime
// bilan o'lchanadi. Bitta oqimdan chaqiriladi.
public sealed class LockLease(IClock clock, Func<string> bootId, LockFile file)
{
    private const long DefaultLeaseMs = 120_000;
    // Hub xatosi yoki buzilgan fayl lock'ni deyarli abadiy qilib qo'ymasin.
    private const long MaxLeaseMs = 3_600_000;

    private ulong? _sequence;
    private long _deadline;

    public bool Locked { get; private set; }
    // Lease amalda. Boshqa oqimdan o'qiladi (process guard): sikl to'xtab qolsa ham muddati o'tgan lock uchun o'ldirilmaydi.
    public bool Armed => clock.UptimeMs < Volatile.Read(ref _deadline);
    // Oxirgi saqlash amalining xatosi: lock'ni qo'llashga to'sqinlik qilmaydi, jurnalga yoziladi.
    public Exception? StoreError { get; private set; }

    public void Apply(HelperLockState state)
    {
        ulong? sequence = null;
        if (state.Sequence is { } text)
        {
            if (!ulong.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var number)) return;
            sequence = number;
        }
        // Dars yo'q: darhol ochiladi va sequence unutiladi.
        if (!state.Locked && sequence == null)
        {
            _sequence = null;
            Release();
            return;
        }
        // Eskirgan holat hech narsani, jumladan lease'ni ham o'zgartirmaydi. Sequence'siz holat har qanday raqamlidan eski.
        if (_sequence is { } current && (sequence == null || sequence < current)) return;
        _sequence = sequence;
        if (!state.Locked)
        {
            Release();
            return;
        }
        // Ko'paytirishdan oldin cheklanadi: juda katta qiymat to'lib lock'ni darhol ochib yubormasin.
        var lease = state.LeaseSeconds <= 0 ? DefaultLeaseMs
            : state.LeaseSeconds >= MaxLeaseMs / 1000 ? MaxLeaseMs
            : state.LeaseSeconds * 1000;
        Locked = true;
        Volatile.Write(ref _deadline, clock.UptimeMs + lease);
        Store(() => file.Save(new SavedLock(bootId(), _sequence, _deadline)));
    }

    public void Tick()
    {
        if (Locked && clock.UptimeMs >= _deadline) Release();
    }

    // Faqat shu boot'da saqlangan va muddati tugamagan lock tiklanadi; aks holda fayl o'chadi va holat ochiq.
    public void Restore()
    {
        SavedLock? saved;
        try { saved = file.Load(); }
        catch (Exception e)
        {
            Store(file.Clear);
            StoreError = e;
            return;
        }
        if (saved == null) return;
        var remaining = saved.DeadlineUptimeMs - clock.UptimeMs;
        if (saved.BootId != bootId() || remaining <= 0 || remaining > MaxLeaseMs)
        {
            Store(file.Clear);
            return;
        }
        (Locked, _sequence) = (true, saved.Sequence);
        Volatile.Write(ref _deadline, saved.DeadlineUptimeMs);
    }

    private void Release()
    {
        if (!Locked) return;
        Locked = false;
        Volatile.Write(ref _deadline, 0);
        Store(file.Clear);
    }

    private void Store(Action action)
    {
        try
        {
            action();
            StoreError = null;
        }
        catch (Exception e) { StoreError = e; }
    }
}
