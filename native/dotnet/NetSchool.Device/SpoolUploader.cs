using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace NetSchool.Device;

public enum SpoolUploaderState { Idle, Uploading, Buffering }

// Qayta urinish foyda bermaydigan bo'lak (masalan, darssiz): spool'dan tashlanadi.
public sealed class PermanentUploadException(string message) : Exception(message);

// Hub ack'ida tugaydi, xatoda istisno beradi. `bytes` spool faylidan ochilgan oqim (boshidan o'qiladi, qaytib tiklanadi).
public interface IRecordingUploader
{
    Task UploadAsync(SpoolEntry entry, Stream bytes, CancellationToken ct);
}

public sealed record SpoolUploaderOptions
{
    public TimeSpan BackoffMin { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffMax { get; init; } = TimeSpan.FromSeconds(30);
    // Sink spool'ga bildirishnomasiz yozadi: bo'sh spool shu oraliqda qayta ko'riladi.
    public TimeSpan Poll { get; init; } = TimeSpan.FromSeconds(5);
    public Random Rng { get; init; } = Random.Shared;
    // Xato sababi (qisqa kod, bayt yoki yo'l emas): faqat o'zgarganda chaqiriladi.
    public Action<string>? Log { get; init; }
}

// Diskdagi spool'ni darsdan mustaqil hubga bo'shatadi (agent umri davomida ishlaydi; Companion `SpoolUploader`): eng eskidan birma-bir,
// ack'da arxivga ko'chiradi, doimiy rad etilganini tashlaydi, vaqtinchalik xatoda backoff bilan o'sha bo'lakni qayta uradi.
// Hubda yozuv o'chiq (409 capability_unavailable) bo'lsa bo'lak saqlanadi.
public sealed class SpoolUploader(ISpoolStore store, IRecordingUploader uploader, Func<long> maxSpoolBytes, SpoolUploaderOptions? options = null)
{
    private readonly SpoolUploaderOptions _opts = options ?? new SpoolUploaderOptions();
    private readonly Lock _gate = new();
    private bool _running;
    // Start/Stop har safar oshadi: to'xtatilayotgan eski sikl yangisi bilan aralashmasin.
    private long _gen;
    private Task? _loop;
    private CancellationTokenSource _abort = new();
    private volatile bool _uploading, _buffering;
    private string? _lastLog;
    // Hub qabul qilgan, lekin spool'dan hali bo'shatilmagan (arxivlash yiqilgan) bo'laklar: qayta yuklanmaydi (trafik), faqat bo'shatiladi.
    // Sikl ipi ishlatadi, Start/testlar boshqa ipdan o'qiydi: `_acceptedGate` ostida. Spool'dan yo'qolgan (evict, boshqa o'chirish) kalitlar har o'tishda
    // tozalanadi; Start'da butunlay tozalanadi.
    private readonly HashSet<string> _accepted = [];
    private readonly Lock _acceptedGate = new();
    private TaskCompletionSource _poke = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // Tarmoq qaytdi: backoff kutayotgan yuklovchi darhol qayta uriniladi.
    public void Poke() => Interlocked.Exchange(ref _poke, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();

    internal int AcceptedCount
    {
        get { lock (_acceptedGate) return _accepted.Count; }
    }

    private bool IsAccepted(string key)
    {
        lock (_acceptedGate) return _accepted.Contains(key);
    }

    public SpoolUploaderState State => _uploading ? SpoolUploaderState.Uploading : _buffering ? SpoolUploaderState.Buffering : SpoolUploaderState.Idle;

    public void Start()
    {
        lock (_gate)
        {
            if (_running) return;
            _running = true;
            lock (_acceptedGate) _accepted.Clear();
            var abort = _abort = new CancellationTokenSource();
            var gen = ++_gen;
            _loop = Task.Run(() => RunAsync(gen, abort.Token));
        }
    }

    // Ishlayotgan yuklashni darhol uzadi: bo'lak spool'da qoladi (keyingi ishga tushishda qayta yuboriladi).
    public async Task StopAsync()
    {
        Task? loop;
        CancellationTokenSource abort;
        lock (_gate)
        {
            _running = false;
            _gen++;
            abort = _abort;
            loop = _loop;
        }
        await abort.CancelAsync();
        if (loop != null) await loop;
        lock (_gate)
        {
            // Kutish paytida Start yangi sikl boshlagan bo'lishi mumkin: uning holatiga tegmaymiz.
            if (ReferenceEquals(_loop, loop))
            {
                _loop = null;
                _buffering = false;
            }
        }
    }

    // Hub 4xx (401, 408, 409, 429 dan tashqari) - qayta urinish foyda bermaydi. 401 tiklanadigan (qayta imzo, soat tuzatilishi): uzilish paytidagi
    // zaxira yo'qolmasin. 409 (`capability_unavailable`: hubda yozuv vaqtincha o'chiq / rolling deploy) - "hozir emas": bo'lak saqlanadi.
    // 403 (qurilma darsga a'zo emas) hech qachon o'tmaydi.
    public static bool IsPermanent(Exception e) =>
        e is PermanentUploadException || e is HubException { Kind: HubErrorKind.Http, Status: >= 400 and < 500 and not (401 or 408 or 409 or 429) };

    private async Task RunAsync(long gen, CancellationToken ct)
    {
        bool Alive() => !ct.IsCancellationRequested && Volatile.Read(ref _gen) == gen;
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        while (Alive())
        {
            try
            {
                if (!await PassAsync(Alive, backoff, ct)) return;
            }
            catch (Exception e) when (!ct.IsCancellationRequested)
            {
                // Kutilmagan xato (masalan, Win32Exception) siklni jim o'ldirmasin: sabab jurnalga, backoff bilan qayta uriniladi.
                Note($"upload pass failed ({e.GetType().Name})");
                _buffering = true;
                await WaitBackoff(backoff, ct);
            }
        }
    }

    // Uzilish kutishi: `Poke` kutishni uzadi va backoff'ni qaytadan boshlaydi. To'liq jitter nolga yaqin kechikish berishi mumkin: ishlamayotgan hubga
    // tez-tez urilmaslik uchun pol.
    private async Task WaitBackoff(Backoff backoff, CancellationToken ct)
    {
        var poked = Volatile.Read(ref _poke).Task;
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var sleep = Task.Delay(TimeSpan.FromTicks(Math.Max(backoff.Next().Ticks, _opts.BackoffMin.Ticks / 2)), wait.Token);
        try
        {
            if (await Task.WhenAny(sleep, poked) == poked) backoff.Reset();
            await wait.CancelAsync();
        }
        catch (OperationCanceledException) { }
    }

    // Bitta o'tish (ro'yxat, yuborish, backoff). false: sikl to'xtatildi.
    private async Task<bool> PassAsync(Func<bool> Alive, Backoff backoff, CancellationToken ct)
    {
        // Uzilish paytida sink yozishda davom etadi: har aylanishda disk chegarasi tekshiriladi.
        try { Evict(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Note($"spool evict failed ({e.GetType().Name})"); }
        IReadOnlyList<SpoolEntry>? entries;
        var attachedBefore = store.Attached;
        try { entries = store.List(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Note($"spool unreadable ({e.GetType().Name})");
            entries = null;
        }
        // Ajratilgan spool'ning bo'sh ro'yxati "bo'laklar yo'qoldi" degani emas: eslab qolingan bo'laklar qayta ulangach qayta yuklanmasin.
        if (entries != null && (entries.Count > 0 || (attachedBefore && store.Attached)))
        {
            var present = entries.Select(e => e.Key).ToHashSet(StringComparer.Ordinal);
            lock (_acceptedGate) _accepted.RemoveWhere(key => !present.Contains(key));
        }
        if (!Alive()) return false;
        if (entries is { Count: 0 })
        {
            _buffering = false;
            await Sleep(_opts.Poll, ct);
            return true;
        }
        var failed = entries == null;
        foreach (var entry in entries ?? [])
        {
            var result = await SendAsync(entry, Alive, ct);
            if (result == Outcome.Halt) return false;
            if (result == Outcome.Retry)
            {
                failed = true;
                break; // qayta ro'yxat: o'sha (eng eski) bo'lak yana birinchi bo'ladi
            }
            backoff.Reset();
        }
        if (!Alive()) return false;
        if (failed)
        {
            _buffering = true;
            await WaitBackoff(backoff, ct);
        }
        return true;
    }

    private enum Outcome { Ok, Retry, Halt }

    // Butun bo'lak davomida holat Uploading (heartbeat bo'laklar orasida Idle ko'rmasin).
    private async Task<Outcome> SendAsync(SpoolEntry entry, Func<bool> alive, CancellationToken ct)
    {
        _uploading = true;
        try
        {
            // Hub allaqachon qabul qilgan, faqat arxivlash yiqilgan bo'lak: qayta yuklanmaydi, faqat bo'shatiladi (trafik isrof bo'lmasin).
            var accepted = IsAccepted(entry.Key);
            Stream? stream = null;
            if (!accepted)
            {
                try
                {
                    stream = store.OpenRead(entry.Key);
                }
                catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException)
                {
                    // Faqat fayl haqiqatan yo'q (evict/remove poygasi) bo'lsa tashlanadi.
                    Note($"spool entry vanished ({e.GetType().Name})");
                }
                catch (Exception e)
                {
                    // Antivirus/indekslovchi vaqtincha ushlab turgan fayl: o'chirilmaydi, backoff bilan qayta uriniladi.
                    Note($"spool entry unreadable, will retry ({e.GetType().Name})");
                    return Outcome.Retry;
                }
            }
            if (stream != null)
            {
                using (stream)
                {
                    if (!alive()) return Outcome.Halt;
                    try
                    {
                        await uploader.UploadAsync(entry, stream, ct);
                        accepted = true;
                        lock (_acceptedGate) _accepted.Add(entry.Key);
                    }
                    catch (Exception e)
                    {
                        // Stop() uzdi: bo'lak spool'da qoladi, hech narsa o'chirilmaydi.
                        if (ct.IsCancellationRequested) return Outcome.Halt;
                        Note(e is HubException h ? $"upload failed ({h.Kind} {h.Status})" : $"upload failed ({e.GetType().Name})");
                        // Doimiy rad etilgan bo'lak abadiy qayta urinilib navbatni to'sib qo'ymasin: tashlanadi.
                        if (!IsPermanent(e)) return Outcome.Retry;
                    }
                }
            }
            try
            {
                // Hub qabul qilgan bo'lak kompyuterda arxivda qoladi; rad etilgani yoki yo'qolgani o'chiriladi.
                if (accepted) store.Archive(entry.Key);
                else store.Remove(entry.Key);
                lock (_acceptedGate) _accepted.Remove(entry.Key);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // Qabul qilingan bo'lak `_accepted` da qoladi: keyingi o'tishda yuklanmaydi, faqat bo'shatishga urinadi.
                Note($"spool entry not released ({e.GetType().Name})");
                return Outcome.Retry;
            }
            return Outcome.Ok;
        }
        finally
        {
            _uploading = false;
        }
    }

    // Disk to'lsa eng eski bo'laklar tashlanadi; eng yangisi har doim qoladi.
    private void Evict()
    {
        var (total, max) = (store.TotalBytes(), maxSpoolBytes());
        if (total <= max) return;
        var entries = store.List();
        for (var i = 0; i < entries.Count - 1 && total > max; i++)
        {
            store.Remove(entries[i].Key);
            total -= entries[i].Size;
        }
    }

    private void Note(string reason)
    {
        if (reason == _lastLog) return;
        _lastLog = reason;
        try { _opts.Log?.Invoke(reason); }
        catch (Exception) { }
    }

    private static async Task Sleep(TimeSpan delay, CancellationToken ct)
    {
        try { await Task.Delay(delay, ct); }
        catch (OperationCanceledException) { }
    }
}

// Bo'lakni hubga yuklaydi: avval imzolangan e'lon (seq bo'yicha idempotent), so'ng baytlar PUT. Hub tayyor bo'lakning takroriy PUT'ini
// e'tiborsiz qoldiradi, shuning uchun yo'qolgan javobdan keyingi qayta urinish xavfsiz. Baytlar spool faylidan oqim bilan ketadi (vaqtinchalik nusxa yo'q).
public sealed class HubRecordingUploader(HubClient hub) : IRecordingUploader
{
    public async Task UploadAsync(SpoolEntry entry, Stream bytes, CancellationToken ct)
    {
        // Darssiz (lessonId yo'q) eski Companion `.webm` bo'lagi: imtihon emas, yuborilmaydi (doimiy rad — spool'dan tashlanadi). Imtihon bo'laklari `.mp4`.
        if (entry.LessonId is null && entry.Key.EndsWith(".webm", StringComparison.Ordinal)) throw new PermanentUploadException("legacy lessonless segment");
        var size = bytes.Length;
        var sha256 = Convert.ToHexStringLower(await SHA256.HashDataAsync(bytes, ct));
        bytes.Position = 0;
        // Darsli bo'lak: lessonId + `visible-lesson`. Darssiz (imtihon) bo'lak: `exam`, lessonId yo'q (null emas, kalit umuman yuborilmaydi — hub strict).
        var body = new JsonObject();
        if (entry.LessonId is { } lesson) body["lessonId"] = lesson.ToString();
        body["captureMode"] = entry.LessonId is { } ? "visible-lesson" : "exam";
        body["seq"] = entry.Seq;
        body["startedAt"] = DateTimeOffset.FromUnixTimeMilliseconds(entry.StartedAt).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        body["durationMs"] = entry.DurationMs;
        body["size"] = size;
        body["sha256"] = sha256;
        var declared = await hub.SendJsonAsync(HttpMethod.Post, "/api/v1/device/recordings", body, DeviceJson.Default.DeclareRecordingReply, HubCall.Default, ct)
            ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
        await hub.UploadAsync($"/api/v1/device/recordings/{declared.Id}/content", bytes, size, ct);
    }
}
