using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace NetSchool.Device;

public sealed record SubmissionQueueOptions
{
    public long MaxTotalBytes { get; init; } = 1L << 30;
    public TimeSpan BackoffMin { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffMax { get; init; } = TimeSpan.FromSeconds(30);
    public Random Rng { get; init; } = Random.Shared;
    // Xato sababi (qisqa kod; fayl nomi yoki bayt emas).
    public Action<string>? Log { get; init; }
}

// Topshiriq natijasi: faqat `Owner` (yuborgan foydalanuvchining SID i) ga ko'rsatiladi. `Id` null: saqlanmaydigan rad javobi.
public sealed record SubmissionResult(Guid? Id, string Owner, NoticeKind Kind, string Name);

// Topshiriqlar navbati (D06): `dir/<id>/{data,meta.json}`. Baytlarni o'quvchi oynasi beradi (xizmat o'quvchi yo'lini ochmaydi),
// katalog nomi va SHA-256 ni xizmatning o'zi hisoblaydi; `meta.json` oxirida yoziladi (tugallanganlik belgisi).
// Yakunlangan yozuv o'rnida `result.json` qoladi (xizmat qayta ishga tushsa ham), egasi ko'rsatganini tasdiqlaguncha.
// Yuklash darsdan mustaqil: har urinish asl `lessonId` bilan e'londan boshlanadi, `pending` bo'lsa butun fayl PUT qilinadi.
// Birma-bir yuboriladi: hub qurilmaga bir vaqtda ko'pi bilan 2 ta yuklanmagan e'longa ruxsat beradi.
public sealed class SubmissionQueue
{
    public const int ChunkBytes = 1 << 20;
    // Hub `fileNameSchema` chegarasi.
    private const int MaxName = 200;

    private readonly HubClient _hub;
    private readonly string _dir;
    private readonly Action<SubmissionResult> _report;
    private readonly SubmissionQueueOptions _opts;
    private readonly Lock _gate = new();
    // Eng eskisi birinchi.
    private readonly List<Entry> _entries = [];
    // Egasiga yetkazilmagan natijalar. shortcut: muddati yo'q (har biri ~200 bayt); qaytib kelmaydigan foydalanuvchilar ko'paysa muddat qo'shiladi.
    private readonly List<SubmissionResult> _results = [];
    private Receiving? _rx;
    private bool _closed;
    private Task _loop = Task.CompletedTask;
    private CancellationTokenSource? _stop;
    private TaskCompletionSource _wake = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed record Entry(string Dir, SubmissionMeta Meta);

    private sealed class Receiving(string owner, long transfer, Guid lesson, string name, long size, string dir) : IDisposable
    {
        public string Owner => owner;
        public long Transfer => transfer;
        public Guid Lesson => lesson;
        public string Name => name;
        public long Size => size;
        public string Dir => dir;
        public long Received { get; set; }
        public FileStream File { get; } = new(Path.Combine(dir, "data"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
        public IncrementalHash Hash { get; } = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);

        public void Dispose()
        {
            File.Dispose();
            Hash.Dispose();
        }
    }

    public SubmissionQueue(HubClient hub, string dir, Action<SubmissionResult> report, SubmissionQueueOptions? options = null)
    {
        (_hub, _dir, _report, _opts) = (hub, Path.GetFullPath(dir), report, options ?? new SubmissionQueueOptions());
        Load();
    }

    public int Count
    {
        get { lock (_gate) return _entries.Count; }
    }

    // Egasiga hali yetkazilmagan natijalar.
    public IReadOnlyList<SubmissionResult> Results(string owner)
    {
        lock (_gate) return _results.Where(r => r.Owner == owner).ToList();
    }

    // Egasining oynasi natijani ko'rsatdi: yozuv o'chadi.
    public void Delivered(string owner, Guid id)
    {
        lock (_gate) if (_results.RemoveAll(r => r.Id == id && r.Owner == owner) == 0) return;
        var dir = Path.Combine(_dir, id.ToString());
        // meta.json birinchi: katalog o'chmay qolsa ham u qayta e'lon qilinmaydi.
        if (Remove(Path.Combine(dir, "meta.json"))) Delete(dir);
    }

    // Faylning navbatdagi bo'lagi. `offset == 0` yangi o'tkazma ochadi (oldingi tugamagani tashlanadi). false: rad etildi (bo'lak tartibi
    // buzilgan yoki navbat to'la/yozib bo'lmadi; keyingisida o'quvchiga bildirishnoma ham chiqadi).
    public bool Accept(string owner, long transfer, Guid lessonId, string name, long size, long offset, ReadOnlySpan<byte> bytes)
    {
        lock (_gate)
        {
            if (_closed) return false;
            try
            {
                if (offset == 0)
                {
                    Drop();
                    var queued = _entries.Sum(e => e.Meta.Size);
                    if (size <= 0 || size > _opts.MaxTotalBytes - queued) return Refused(owner, name, "queue full or empty file");
                    var dir = Path.Combine(_dir, Guid.NewGuid().ToString());
                    Directory.CreateDirectory(dir);
                    _rx = new Receiving(owner, transfer, lessonId, CleanName(name), size, dir);
                }
                // Begona o'tkazma joriysiga tegmaydi.
                if (_rx is not { } rx || rx.Transfer != transfer || rx.Owner != owner) return false;
                if (offset != rx.Received || lessonId != rx.Lesson || size != rx.Size || bytes.Length is 0 or > ChunkBytes || bytes.Length > rx.Size - rx.Received)
                {
                    Drop();
                    return false;
                }
                rx.File.Write(bytes);
                rx.Hash.AppendData(bytes);
                rx.Received += bytes.Length;
                if (rx.Received == rx.Size) Commit(rx);
                return true;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Drop();
                return Refused(owner, name, $"queue write failed ({e.GetType().Name})");
            }
        }
    }

    // UI uzildi: tugamagan o'tkazma o'chiriladi.
    public void Abandon()
    {
        lock (_gate) Drop();
    }

    public void Poke() => Interlocked.Exchange(ref _wake, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();

    public void Start()
    {
        lock (_gate)
        {
            if (_stop != null || _closed) return;
            var stop = _stop = new CancellationTokenSource();
            _loop = Task.Run(() => RunAsync(stop.Token));
        }
    }

    // Yakuniy to'xtatish: yuklash uziladi (yozuv diskda qoladi), yangi topshiriq qabul qilinmaydi.
    public async Task StopAsync()
    {
        CancellationTokenSource? stop;
        lock (_gate)
        {
            _closed = true;
            Drop();
            stop = _stop;
            _stop = null;
        }
        if (stop == null) return;
        await stop.CancelAsync();
        await _loop;
        stop.Dispose();
    }

    private bool Refused(string owner, string name, string why)
    {
        Note(why);
        Tell(new SubmissionResult(null, owner, NoticeKind.SubmitFailed, CleanName(name)));
        return false;
    }

    private void Commit(Receiving rx)
    {
        rx.File.Flush(true);
        rx.File.Dispose();
        var meta = new SubmissionMeta
        {
            LessonId = rx.Lesson, Owner = rx.Owner, Name = rx.Name, Size = rx.Size, Sha256 = Convert.ToHexStringLower(rx.Hash.GetHashAndReset()),
            CreatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        // Aynan shu fayl navbatda turibdi (tugma qayta bosildi): ikkinchi nusxa 1 GiB chegarasini yemasin.
        if (_entries.Any(e => e.Meta with { CreatedAt = 0 } == meta with { CreatedAt = 0 })) Delete(rx.Dir);
        else
        {
            JsonFile.Write(Path.Combine(rx.Dir, "meta.json"), meta, DeviceJson.Default.SubmissionMeta);
            _entries.Add(new Entry(rx.Dir, meta));
        }
        rx.Dispose();
        _rx = null;
        Poke();
    }

    private void Drop()
    {
        if (_rx is not { } rx) return;
        _rx = null;
        rx.Dispose();
        Delete(rx.Dir);
    }

    private void Load()
    {
        if (!Directory.Exists(_dir)) return;
        foreach (var dir in Directory.EnumerateDirectories(_dir).ToList())
        {
            try
            {
                var named = Guid.TryParse(Path.GetFileName(dir), out var id);
                // Yakunlangan: `meta.json` yoki bayt o'chmay qolgan bo'lsa ham qayta e'lon qilinmaydi ("dars tugagan" yolg'oni chiqmasin).
                if (named && JsonFile.Read(Path.Combine(dir, "result.json"), DeviceJson.Default.SubmissionOutcome) is { } done)
                {
                    _results.Add(new SubmissionResult(id, done.Owner, done.Kind, done.Name));
                    Remove(Path.Combine(dir, "meta.json"));
                    Remove(Path.Combine(dir, "data"));
                    continue;
                }
                var meta = JsonFile.Read(Path.Combine(dir, "meta.json"), DeviceJson.Default.SubmissionMeta);
                var data = new FileInfo(Path.Combine(dir, "data"));
                if (named && meta != null && data.Exists && data.Length == meta.Size) _entries.Add(new Entry(dir, meta));
                else Delete(dir);
            }
            // O'qib bo'lmadi (band fayl): o'chirilmaydi, keyingi ishga tushishda qayta o'qiladi.
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Note($"queue entry unreadable ({e.GetType().Name})"); }
        }
        _entries.Sort((a, b) => a.Meta.CreatedAt.CompareTo(b.Meta.CreatedAt));
    }

    private async Task RunAsync(CancellationToken ct)
    {
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        while (!ct.IsCancellationRequested)
        {
            // Ro'yxatdan oldin olinadi: urinish paytidagi `Poke` yo'qolmaydi.
            var wake = Volatile.Read(ref _wake).Task;
            Entry? next;
            lock (_gate) next = _entries.FirstOrDefault();
            if (next == null)
            {
                await WaitAsync(wake, Timeout.InfiniteTimeSpan, ct);
                continue;
            }
            try
            {
                await SendAsync(next, ct);
                Finish(next, NoticeKind.Submitted);
                backoff.Reset();
            }
            catch (Exception e) when (!ct.IsCancellationRequested)
            {
                if (Permanent(e) is { } kind)
                {
                    Note(e is HubException h ? $"submission dropped ({h.Status} {h.Reason ?? h.Code})" : $"submission dropped ({e.GetType().Name})");
                    Finish(next, kind);
                    continue;
                }
                Note(e is HubException hub ? $"submission will retry ({hub.Kind} {hub.Status})" : $"submission will retry ({e.GetType().Name})");
                var pause = TimeSpan.FromTicks(Math.Max(backoff.Next().Ticks, _opts.BackoffMin.Ticks / 2));
                if (await WaitAsync(wake, pause, ct)) backoff.Reset();
            }
            catch (Exception) { return; }
        }
    }

    // true: `wake` muddatdan oldin keldi.
    private static async Task<bool> WaitAsync(Task wake, TimeSpan limit, CancellationToken ct)
    {
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var first = await Task.WhenAny(wake, Task.Delay(limit, timer.Token));
        await timer.CancelAsync();
        return first == wake;
    }

    // Qaytgani: yozuv tashlanadi. Hub 403/409 - dars tugagan yoki qurilma a'zo emas (dars hech qachon almashtirilmaydi).
    private static NoticeKind? Permanent(Exception e) => e switch
    {
        HubException { Kind: HubErrorKind.Http, Status: >= 400 and < 500 and not (401 or 408 or 425 or 429) } h =>
            h.Status is 403 or 409 && h.Reason != "quota_exceeded" && h.Code != "capability_unavailable" ? NoticeKind.SubmitLessonEnded : NoticeKind.SubmitFailed,
        InvalidDataException or FileNotFoundException or DirectoryNotFoundException => NoticeKind.SubmitFailed,
        _ => null,
    };

    private async Task SendAsync(Entry entry, CancellationToken ct)
    {
        var meta = entry.Meta;
        var body = new JsonObject { ["lessonId"] = meta.LessonId.ToString(), ["name"] = meta.Name, ["size"] = meta.Size, ["sha256"] = meta.Sha256 };
        var declared = await _hub.SendJsonAsync(HttpMethod.Post, "/api/v1/device/files", body, DeviceJson.Default.DeclareFileReply, HubCall.Default, ct)
            ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
        if (declared.Status == "ready") return;
        await using var data = File.OpenRead(Path.Combine(entry.Dir, "data"));
        if (data.Length != meta.Size) throw new InvalidDataException("navbatdagi fayl hajmi o'zgargan");
        await _hub.UploadAsync($"/api/v1/device/files/{declared.Id}/content", data, meta.Size, ct);
    }

    private void Finish(Entry entry, NoticeKind kind)
    {
        var result = new SubmissionResult(Guid.Parse(Path.GetFileName(entry.Dir)), entry.Meta.Owner, kind, entry.Meta.Name);
        // Tartib: natija, meta.json, bayt.
        try
        {
            JsonFile.Write(Path.Combine(entry.Dir, "result.json"), new SubmissionOutcome { Owner = result.Owner, Kind = kind, Name = result.Name },
                DeviceJson.Default.SubmissionOutcome);
        }
        // Yozib bo'lmadi: natija faqat xotirada (xizmat ishlab turguncha).
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Note($"result not saved ({e.GetType().Name})"); }
        Remove(Path.Combine(entry.Dir, "meta.json"));
        Remove(Path.Combine(entry.Dir, "data"));
        lock (_gate)
        {
            _entries.Remove(entry);
            _results.Add(result);
        }
        Tell(result);
    }

    private void Tell(SubmissionResult result)
    {
        try { _report(result); }
        catch (Exception) { }
    }

    private bool Remove(string file)
    {
        try
        {
            File.Delete(file);
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Note($"queue file not removed ({e.GetType().Name})");
            return false;
        }
    }

    private void Delete(string dir)
    {
        try { Directory.Delete(dir, true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Note($"queue entry not removed ({e.GetType().Name})"); }
    }

    private void Note(string reason)
    {
        try { _opts.Log?.Invoke(reason); }
        catch (Exception) { }
    }

    // Quvurdan kelgan nom: faqat oxirgi qism, hub taqiqlagan belgilar almashtiriladi, 200 belgigacha. Yo'l sifatida ishlatilmaydi.
    private static string CleanName(string name)
    {
        var clean = new StringBuilder();
        foreach (var rune in name[(name.LastIndexOfAny(['/', '\\']) + 1)..].EnumerateRunes())
        {
            var next = LessonFiles.Hidden(rune) ? new Rune('_') : rune;
            if (clean.Length + next.Utf16SequenceLength > MaxName) break;
            clean.Append(next.ToString());
        }
        var result = clean.ToString().Trim();
        return result.Length == 0 ? "fayl" : result;
    }
}
