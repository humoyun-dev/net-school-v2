using System.Security.Cryptography;
using System.Text.Json;
using NetSchool.Device;

// `recording.test.ts` (SpoolUploader, isPermanentUploadError) va `recording-upload` (HubRecordingUploader).
internal sealed class FakeStore : ISpoolStore
{
    private readonly Lock _gate = new();
    private readonly SortedDictionary<string, (SpoolEntry Entry, byte[] Bytes)> _items = new(StringComparer.Ordinal);
    private readonly List<string> _removed = [], _archived = [];
    private int _n;

    public bool Archives { get; set; }
    // Spool ajratilgan (SpoolHolder.Current == null): ro'yxat bo'sh, `Attached` false.
    public volatile bool Detached;
    public bool Attached => !Detached;
    // Berilsa arxivlash/o'chirish shu istisnoni beradi (zanjir ishonchsiz, kutilmagan Win32 xatosi).
    public Func<Exception?> ReleaseFault { get; set; } = () => null;
    public Func<string, Exception?> ReadFault { get; set; } = _ => null;
    public List<string> Removed { get { lock (_gate) return [.. _removed]; } }
    public List<string> Archived { get { lock (_gate) return [.. _archived]; } }
    public int Count { get { lock (_gate) return _items.Count; } }

    public SpoolEntry Put(long startedAt, int size = 10, Guid? lesson = null)
    {
        lock (_gate)
        {
            var key = $"{startedAt:D15}_{++_n}.mp4";
            var entry = new SpoolEntry(key, lesson ?? Checks.Lesson, startedAt / 1000, startedAt, 1_000, size);
            _items[key] = (entry, new byte[size]);
            return entry;
        }
    }

    // Poyga sinovlari: ro'yxat olinishidan oldin ajratish / olingandan keyin qayta ulash.
    public volatile bool DetachOnList;
    public volatile Action? OnList;
    public IReadOnlyList<SpoolEntry> List()
    {
        if (DetachOnList)
        {
            DetachOnList = false;
            Detached = true;
        }
        IReadOnlyList<SpoolEntry> result;
        lock (_gate) result = Detached ? [] : _items.Values.Select(v => v.Entry).OrderBy(e => e.StartedAt).ThenBy(e => e.Seq).ToList();
        OnList?.Invoke();
        return result;
    }

    public Stream OpenRead(string key)
    {
        if (ReadFault(key) is { } fault) throw fault;
        lock (_gate) return _items.TryGetValue(key, out var item) ? new MemoryStream(item.Bytes) : throw new FileNotFoundException(key);
    }

    public void Remove(string key) { lock (_gate) { if (_items.Remove(key)) _removed.Add(key); } }

    public void Archive(string key)
    {
        if (ReleaseFault() is { } fault) throw fault;
        lock (_gate)
        {
            if (!Archives) { if (_items.Remove(key)) _removed.Add(key); return; }
            if (_items.Remove(key)) _archived.Add(key);
        }
    }

    public long TotalBytes() { lock (_gate) return _items.Values.Sum(v => v.Entry.Size); }
}

internal sealed class FakeUploader : IRecordingUploader
{
    private readonly Lock _gate = new();
    private readonly List<string> _sent = [];
    public Func<SpoolEntry, Exception?> Fault { get; set; } = _ => null;
    public TaskCompletionSource? Gate { get; set; }
    public List<string> Sent { get { lock (_gate) return [.. _sent]; } }
    public int Attempts;

    public async Task UploadAsync(SpoolEntry entry, Stream bytes, CancellationToken ct)
    {
        Interlocked.Increment(ref Attempts);
        if (Gate is { } gate) await gate.Task.WaitAsync(ct);
        if (Fault(entry) is { } fault) throw fault;
        lock (_gate) _sent.Add(entry.Key);
    }
}

internal static class UploaderChecks
{
    private static readonly SpoolUploaderOptions Fast = new() { BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(80), Poll = TimeSpan.FromMilliseconds(30) };
    private const long Cap = 1000;

    public static async Task RunAsync()
    {
        Permanence();
        await Draining();
        await Failures();
        await Stopping();
        await Hub();
        await Release();
        await AcceptedMemo();
        await DetachedSpool();
        await PokeWakes();
    }

    // `_accepted` eslab qolish: spool'dan yo'qolgan bo'lak unutiladi (evict), Start'da tozalanadi.
    private static async Task AcceptedMemo()
    {
        var store = new FakeStore { Archives = true };
        store.Put(1_000);
        store.ReleaseFault = () => new IOException("zanjir ishonchsiz");
        var up = new FakeUploader();
        var uploader = new SpoolUploader(store, up, () => Cap, Fast);
        uploader.Start();
        await Checks.Eventually(() => up.Sent.Count == 1 && uploader.AcceptedCount == 1, "arxivlash yiqildi: qabul qilingan bo'lak eslab qolindi");
        await Task.Delay(150);
        Check.Eq(up.Sent.Count, 1, "eslab qolingan bo'lak qayta yuklanmaydi");
        store.Remove(store.List()[0].Key);
        await Checks.Eventually(() => uploader.AcceptedCount == 0, "spool'dan yo'qolgan bo'lak eslashdan o'chirildi (evict)");
        store.Put(2_000);
        await Checks.Eventually(() => uploader.AcceptedCount == 1, "yangi bo'lak yana eslab qolindi");
        await uploader.StopAsync();
        uploader.Start();
        Check.Eq(uploader.AcceptedCount, 0, "Start eslashni tozalaydi (yangi sikl boshidan)");
        await uploader.StopAsync();
    }

    // Tarmoq qaytdi (`Poke`): 30 s backoff kutayotgan yuklovchi darhol qayta uriniladi.
    private static async Task PokeWakes()
    {
        var store = new FakeStore { Archives = true };
        store.Put(1_000);
        var up = new FakeUploader { Fault = _ => new IOException("tarmoq") };
        var uploader = new SpoolUploader(store, up, () => Cap, new SpoolUploaderOptions { BackoffMin = TimeSpan.FromSeconds(30), BackoffMax = TimeSpan.FromSeconds(30), Poll = TimeSpan.FromMilliseconds(30), Rng = new FixedRandom(0.99) });
        uploader.Start();
        await Checks.Eventually(() => up.Attempts >= 1 && uploader.State == SpoolUploaderState.Buffering, "yuklash yiqildi: 30 s backoff");
        up.Fault = _ => null;
        uploader.Poke();
        await Checks.Eventually(() => up.Sent.Count == 1, "Poke backoff'ni kutmay yuklashni qayta urdi", 2_000);
        await uploader.StopAsync();
    }

    // Spool ajratilganda ro'yxat bo'sh: bu "bo'lak yo'qoldi" emas. Hub qabul qilgan bo'lak qayta ulangach qayta yuklanmasligi kerak.
    private static async Task DetachedSpool()
    {
        var store = new FakeStore { Archives = true };
        store.Put(1_000);
        store.ReleaseFault = () => new IOException("zanjir ishonchsiz");
        var up = new FakeUploader();
        var uploader = new SpoolUploader(store, up, () => Cap, Fast);
        uploader.Start();
        await Checks.Eventually(() => up.Sent.Count == 1 && uploader.AcceptedCount == 1, "ajratishdan oldin: qabul qilingan bo'lak eslab qolindi");
        store.Detached = true;
        await Task.Delay(200);
        Check.Eq(uploader.AcceptedCount, 1, "spool ajratilgan: bo'sh ro'yxat eslashni tozalamaydi");
        // `List()` paytida qayta ulandi: ro'yxat bo'sh, `Attached` esa keyin true. Bu ham eslashni tozalamasin.
        store.OnList = () => { store.OnList = null; store.Detached = false; };
        await Task.Delay(200);
        Check.True(!store.Detached && uploader.AcceptedCount == 1 && up.Sent.Count == 1, "ro'yxat olinayotganda qayta ulandi: eslash saqlandi, qayta yuklash yo'q");
        // `List()` paytida ajratildi: oldin `Attached` true edi.
        store.DetachOnList = true;
        await Task.Delay(200);
        Check.True(store.Detached && uploader.AcceptedCount == 1, "ro'yxat olinayotganda ajratildi: eslash saqlandi");
        store.Detached = false;
        store.ReleaseFault = () => null;
        await Checks.Eventually(() => store.Count == 0, "qayta ulangach bo'lak bo'shatildi");
        Check.Eq(up.Sent.Count, 1, "ajratish va qayta ulashdan keyin hub qabul qilgan bo'lak qayta yuklanmadi");
        await uploader.StopAsync();
    }

    // Arxivlash yiqilsa (ishonchsiz zanjir, kutilmagan Win32 xatosi): sikl o'lmaydi, qabul qilingan bo'lak QAYTA YUKLANMAYDI (trafik), faqat bo'shatiladi.
    private static async Task Release()
    {
        var store = new FakeStore { Archives = true };
        store.Put(1_000);
        store.Put(2_000);
        var faults = new Queue<Exception>([new IOException("zanjir ishonchsiz"), new UnauthorizedAccessException("zanjir ishonchsiz"), new System.ComponentModel.Win32Exception(5)]);
        store.ReleaseFault = () => faults.TryDequeue(out var fault) ? fault : null;
        var up = new FakeUploader();
        var logs = new List<string>();
        var uploader = new SpoolUploader(store, up, () => Cap, Fast with { Log = logs.Add });
        uploader.Start();
        await Checks.Eventually(() => store.Count == 0, "arxivlash bir necha marta yiqilgach ham spool bo'shadi (sikl o'lmadi)");
        Check.Eq(up.Sent.Count, 2, "qabul qilingan bo'laklar arxivlash xatosidan keyin qayta yuklanmadi (har biri bir marta)");
        Check.True(store.Archived.Count == 2 && logs.Any(l => l.Contains("Win32Exception", StringComparison.Ordinal)), "kutilmagan Win32 xatosi jurnalga tushdi, sikl davom etdi");
        await uploader.StopAsync();
    }

    private static void Permanence()
    {
        static HubException Http(int status) => new(HubErrorKind.Http, status, "x", null);
        foreach (var status in new[] { 400, 403, 404, 410, 413, 422 })
            Check.True(SpoolUploader.IsPermanent(Http(status)), $"hub {status} doimiy rad");
        foreach (var status in new[] { 401, 408, 409, 429, 500, 502, 503 })
            Check.True(!SpoolUploader.IsPermanent(Http(status)), $"hub {status} vaqtinchalik");
        Check.True(!SpoolUploader.IsPermanent(new HubException(HubErrorKind.Network, null, null, null)) && !SpoolUploader.IsPermanent(new HubException(HubErrorKind.Timeout, null, null, null)) && !SpoolUploader.IsPermanent(new IOException("x")), "tarmoq, timeout va begona xato vaqtinchalik");
        Check.True(SpoolUploader.IsPermanent(new PermanentUploadException("x")), "PermanentUploadException doimiy");
    }

    private static async Task Draining()
    {
        var store = new FakeStore();
        var up = new FakeUploader();
        store.Put(3_000); store.Put(1_000); store.Put(2_000);
        var uploader = new SpoolUploader(store, up, () => Cap, Fast);
        Check.Eq(uploader.State, SpoolUploaderState.Idle, "yuklovchi dastlab idle");
        uploader.Start();
        await Checks.Eventually(() => store.Count == 0, "spool bo'shatildi");
        Check.True(up.Sent.Select(k => k[..15]).SequenceEqual(["000000000001000", "000000000002000", "000000000003000"]), "eng eskidan boshlab birma-bir yuborildi");
        Check.Eq(store.Removed.Count, 3, "ack'dan keyin bo'laklar o'chirildi (arxiv yo'q)");

        // Bo'sh spool qayta ko'riladi: yangi bo'lak darssiz ham yuboriladi.
        store.Put(4_000);
        await Checks.Eventually(() => up.Sent.Count == 4, "bo'sh spool'da paydo bo'lgan bo'lak yuborildi");
        await uploader.StopAsync();
        Check.Eq(uploader.State, SpoolUploaderState.Idle, "stopdan keyin idle");

        // Arxiv bo'lsa qabul qilingan bo'lak arxivga ketadi, rad etilgani o'chadi.
        var archive = new FakeStore { Archives = true };
        var mixed = new FakeUploader { Fault = e => e.StartedAt == 2_000 ? new HubException(HubErrorKind.Http, 403, "scope_denied", null) : null };
        archive.Put(1_000); archive.Put(2_000);
        var second = new SpoolUploader(archive, mixed, () => Cap, Fast);
        second.Start();
        await Checks.Eventually(() => archive.Count == 0, "arxiv: spool bo'shadi");
        Check.True(archive.Archived.Count == 1 && archive.Removed.Count == 1, "qabul qilingani arxivga, doimiy rad etilgani o'chirildi");
        await second.StopAsync();
    }

    private static async Task Failures()
    {
        // Vaqtinchalik xato: bo'lak o'chirilmaydi, backoff bilan qayta uriniladi, state buffering.
        var store = new FakeStore();
        var calls = new List<long>();
        var up = new FakeUploader { Fault = _ => { lock (calls) calls.Add(Environment.TickCount64); return calls.Count < 4 ? new HubException(HubErrorKind.Network, null, null, null) : null; } };
        store.Put(1_000);
        var uploader = new SpoolUploader(store, up, () => Cap, Fast);
        uploader.Start();
        await Checks.Eventually(() => uploader.State == SpoolUploaderState.Buffering, "vaqtinchalik xato: buffering");
        Check.Eq(store.Count, 1, "xatoda bo'lak spool'da qoladi");
        await Checks.Eventually(() => store.Count == 0, "qayta urinish muvaffaqiyatli bo'ldi");
        Check.True(up.Sent.Count == 1 && up.Attempts == 4, "xuddi shu bo'lak qayta yuborildi");
        await uploader.StopAsync();

        // Hub 409 (yozuv hubda o'chiq): bo'lak saqlanadi va qayta uriniladi.
        var held = new FakeStore();
        held.Put(1_000);
        var disabled = new FakeUploader { Fault = _ => new HubException(HubErrorKind.Http, 409, "capability_unavailable", null) };
        var wait = new SpoolUploader(held, disabled, () => Cap, Fast);
        wait.Start();
        await Checks.Eventually(() => disabled.Attempts >= 3, "409: qayta uriniladi");
        Check.True(held.Count == 1 && held.Removed.Count == 0, "409: bo'lak o'chirilmaydi");
        await wait.StopAsync();

        // Vaqtincha band fayl (antivirus): o'chirilmaydi. Yo'qolgan fayl (FileNotFound): tashlanadi.
        var busy = new FakeStore();
        busy.Put(1_000);
        var busyFirst = true;
        busy.ReadFault = _ => busyFirst ? new IOException("sharing violation") : null;
        var ok = new FakeUploader();
        var reader = new SpoolUploader(busy, ok, () => Cap, Fast);
        reader.Start();
        await Checks.Eventually(() => reader.State == SpoolUploaderState.Buffering, "o'qib bo'lmadi: buffering");
        Check.True(busy.Count == 1 && ok.Attempts == 0, "o'qish xatosi: bo'lak o'chirilmaydi, yuborilmaydi");
        busyFirst = false;
        await Checks.Eventually(() => busy.Count == 0 && ok.Sent.Count == 1, "keyingi urinishda yuborildi");
        await reader.StopAsync();

        var vanished = new FakeStore();
        vanished.Put(1_000); vanished.Put(2_000);
        var gone = true;
        vanished.ReadFault = key => gone && key.StartsWith("000000000001000", StringComparison.Ordinal) ? new FileNotFoundException(key) : null;
        var next = new FakeUploader();
        var drop = new SpoolUploader(vanished, next, () => Cap, Fast);
        drop.Start();
        await Checks.Eventually(() => next.Sent.Count == 1, "yo'qolgan bo'lak tashlandi, navbat davom etdi");
        Check.True(next.Sent[0].StartsWith("000000000002000", StringComparison.Ordinal), "keyingi bo'lak yuborildi");
        await drop.StopAsync();

        // Oddiy hub 400: tashlanadi (navbatni to'smaydi).
        var bad = new FakeStore();
        bad.Put(1_000); bad.Put(2_000);
        var fourHundred = new FakeUploader { Fault = e => e.StartedAt == 1_000 ? new HubException(HubErrorKind.Http, 400, "validation_failed", null) : null };
        var plain = new SpoolUploader(bad, fourHundred, () => Cap, Fast);
        plain.Start();
        await Checks.Eventually(() => bad.Count == 0, "400: bo'lak tashlandi va keyingisi yuborildi");
        Check.Eq(fourHundred.Sent.Count, 1, "faqat ikkinchi bo'lak yuborildi");
        await plain.StopAsync();

        // Disk to'lsa eng eskilari tashlanadi, eng yangisi doim qoladi; kutish paytida paydo bo'lganlari ham.
        var full = new FakeStore();
        full.Put(1_000, 600); full.Put(2_000, 600); full.Put(3_000, 600);
        var stuck = new FakeUploader { Fault = _ => new HubException(HubErrorKind.Network, null, null, null) };
        var evictor = new SpoolUploader(full, stuck, () => Cap, Fast);
        evictor.Start();
        await Checks.Eventually(() => full.Count == 1, "chegaradan oshgan spool: eng eskilari tashlandi");
        Check.True(full.List()[0].StartedAt == 3_000, "eng yangi bo'lak qoldi");
        full.Put(4_000, 600);
        await Checks.Eventually(() => full.Count == 1 && full.List()[0].StartedAt == 4_000, "kutish paytida to'lgan spool ham tozalanadi");
        await evictor.StopAsync();
    }

    private static async Task Stopping()
    {
        // stop() yuklashni darhol uzadi, bo'lak spool'da qoladi.
        var store = new FakeStore();
        store.Put(1_000);
        var up = new FakeUploader { Gate = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        var uploader = new SpoolUploader(store, up, () => Cap, Fast);
        uploader.Start();
        await Checks.Eventually(() => uploader.State == SpoolUploaderState.Uploading, "yuklash ketmoqda");
        var started = Environment.TickCount64;
        await uploader.StopAsync();
        Check.True(Environment.TickCount64 - started < 500 && store.Count == 1 && store.Removed.Count == 0, "stop() yuklashni uzadi, bo'lak saqlanadi");

        // Qayta start: ikki sikl aralashmaydi.
        up.Gate = null;
        uploader.Start();
        uploader.Start();
        await Checks.Eventually(() => store.Count == 0, "qayta start: spool bo'shatildi");
        Check.Eq(up.Sent.Count, 1, "ikkita start bitta sikl");
        await uploader.StopAsync();
        var afterStop = up.Attempts;
        store.Put(9_000);
        await Task.Delay(120);
        Check.Eq(up.Attempts, afterStop, "stopdan keyin hech narsa yuborilmaydi");

        // Backoff paytida stop timerni tozalaydi va holatni tiklaydi.
        var failing = new FakeStore();
        failing.Put(1_000);
        var net = new FakeUploader { Fault = _ => new HubException(HubErrorKind.Network, null, null, null) };
        var buffering = new SpoolUploader(failing, net, () => Cap, new SpoolUploaderOptions { BackoffMin = TimeSpan.FromSeconds(30), BackoffMax = TimeSpan.FromSeconds(30), Poll = TimeSpan.FromMilliseconds(30) });
        buffering.Start();
        await Checks.Eventually(() => buffering.State == SpoolUploaderState.Buffering, "backoff: buffering");
        var t = Environment.TickCount64;
        await buffering.StopAsync();
        Check.True(Environment.TickCount64 - t < 1_000 && buffering.State == SpoolUploaderState.Idle, "backoff paytida stop darhol, holat idle");
    }

    // HubRecordingUploader: e'lon (imzolangan JSON) va baytlar PUT, kontent hub kutgan SHA-256 va hajm bilan.
    private static async Task Hub()
    {
        var ca = TestCa.Create("Rec CA");
        var content = new byte[3000];
        RandomNumberGenerator.Fill(content);
        content[..4].AsSpan().Clear();
        "ftyp"u8.CopyTo(content.AsSpan(4));
        var declared = new List<JsonDocument>();
        byte[]? put = null;
        var declareStatus = 200;
        await using var hub = new TestHub(ca.Issue("localhost"), r =>
        {
            if (r.Method == "POST" && r.Path == "/api/v1/device/recordings")
            {
                declared.Add(JsonDocument.Parse(r.Body));
                return declareStatus == 200 ? TestReply.Json(200, """{"id":"6f1d1e0a-4b6c-4b7d-9d7e-0a1b2c3d4e5f"}""") : TestReply.Json(declareStatus, """{"error":{"code":"capability_unavailable","message":"Recording is disabled"}}""");
            }
            if (r.Method == "PUT" && r.Path == "/api/v1/device/recordings/6f1d1e0a-4b6c-4b7d-9d7e-0a1b2c3d4e5f/content")
            {
                put = r.Body;
                return r.Headers["content-type"] == "application/octet-stream" ? new TestReply(204, []) : TestReply.Json(400, """{"error":{"code":"validation_failed","message":"x"}}""");
            }
            return new TestReply(404, []);
        });
        using var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var uploader = new HubRecordingUploader(client);
        var entry = new SpoolEntry("k.mp4", Checks.Lesson, 1_800_000_000, 1_800_000_000_123, 59_000, content.Length);
        await uploader.UploadAsync(entry, new MemoryStream(content), CancellationToken.None);
        var body = declared.Single().RootElement;
        Check.True(body.GetProperty("lessonId").GetString() == Checks.Lesson.ToString() && body.GetProperty("captureMode").GetString() == "visible-lesson", "e'lon: lessonId va captureMode=visible-lesson");
        Check.True(body.GetProperty("seq").GetInt64() == 1_800_000_000 && body.GetProperty("durationMs").GetInt32() == 59_000 && body.GetProperty("size").GetInt32() == content.Length, "e'lon: seq, durationMs, size");
        Check.Eq(body.GetProperty("startedAt").GetString(), "2027-01-15T08:00:00.123Z", "e'lon: startedAt ISO-8601 UTC");
        Check.Eq(body.GetProperty("sha256").GetString(), Convert.ToHexStringLower(SHA256.HashData(content)), "e'lon: sha256 baytlarniki");
        Check.True(put != null && put.AsSpan().SequenceEqual(content), "baytlar o'zgarishsiz PUT qilindi");
        Check.Eq(body.EnumerateObject().Count(), 7, "e'londa ortiqcha maydon yo'q (hub strict)");

        // Darssiz (imtihon) bo'lak: declare lessonId'siz, captureMode=exam (kalit null emas, umuman yuborilmaydi — hub strict).
        await uploader.UploadAsync(entry with { LessonId = null }, new MemoryStream(content), CancellationToken.None);
        var exam = declared[^1].RootElement;
        Check.True(!exam.TryGetProperty("lessonId", out _) && exam.GetProperty("captureMode").GetString() == "exam", "imtihon e'loni: lessonId yo'q, captureMode=exam");
        Check.True(exam.GetProperty("seq").GetInt64() == 1_800_000_000 && exam.GetProperty("size").GetInt32() == content.Length && exam.EnumerateObject().Count() == 6, "imtihon e'loni: seq/size bor, lessonId'siz 6 maydon");
        Check.Eq(declared.Count, 2, "imtihon bo'lagi ham hubga e'lon qilindi");

        // Eski Companion darssiz `.webm` bo'lagi (imtihon emas): doimiy rad, hubga e'lon qilinmaydi.
        await Check.ThrowsAsync<PermanentUploadException>(() => uploader.UploadAsync(new SpoolEntry("100_1_500_none.webm", null, 1, 1_800_000_000_000, 500, content.Length), new MemoryStream(content), CancellationToken.None), "eski darssiz .webm: doimiy rad");
        Check.Eq(declared.Count, 2, "eski .webm hubga e'lon qilinmadi");

        // Hub yozuvni o'chirgan: 409 (HubException), bo'lak saqlanadi.
        declareStatus = 409;
        var refused = await Check.ThrowsAsync<HubException>(() => uploader.UploadAsync(entry, new MemoryStream(content), CancellationToken.None), "hubda yozuv o'chiq: istisno");
        Check.True(refused.Status == 409 && !SpoolUploader.IsPermanent(refused), "409 vaqtinchalik: bo'lak spool'da qoladi");
    }
}
