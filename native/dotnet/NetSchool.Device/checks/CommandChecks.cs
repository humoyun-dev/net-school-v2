using System.Text.Json;
using NetSchool.Device;

internal sealed class FakeClock : IClock
{
    public long MonotonicMs { get; set; }
    public long UptimeMs { get; set; } = 5_000_000;
    public long WallMs { get; set; } = 1_800_000_000_000;
    public long BootWallMs => WallMs - UptimeMs;

    // Haqiqiy vaqt o'tishi: monoton ham, uptime ham, devor soati ham.
    public void Advance(long ms)
    {
        MonotonicMs += ms;
        UptimeMs += ms;
        WallMs += ms;
    }
}

internal sealed class FakeUi : IStudentUi
{
    private readonly Lock _gate = new();
    private readonly List<string> _messages = [];
    private readonly List<AgentStatus> _statuses = [];
    private readonly List<StudentNotice> _notices = [];

    // Berilmasa chizish darhol tasdiqlanadi.
    public Func<Guid, string, TimeSpan, CancellationToken, Task<bool>>? Show { get; set; }
    public bool ThrowOnPublish { get; set; }
    // Berilsa Publish shu belgi o'rnatilguncha bloklanadi (sekin quvur).
    public ManualResetEventSlim? PublishGate { get; set; }
    public List<string> Messages { get { lock (_gate) return [.. _messages]; } }
    public List<AgentStatus> Statuses { get { lock (_gate) return [.. _statuses]; } }
    public List<StudentNotice> Notices { get { lock (_gate) return [.. _notices]; } }

    public Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct)
    {
        lock (_gate) _messages.Add(text);
        return Show?.Invoke(commandId, text, ttl, ct) ?? Task.FromResult(true);
    }

    public void Publish(AgentStatus status)
    {
        PublishGate?.Wait();
        lock (_gate) _statuses.Add(status);
        if (ThrowOnPublish) throw new InvalidOperationException("UI yopilgan");
    }

    public void Notice(StudentNotice notice)
    {
        lock (_gate) _notices.Add(notice);
    }
}

// Haqiqiy HubClient + TLS TestHub: kvitansiyalarni yozib boradi, ixtiyoriy xato kiritadi.
internal sealed class Rig : IAsyncDisposable
{
    public const long Now = 1_800_000_000_000;
    private static int _counter;

    private readonly Lock _gate = new();
    private readonly List<(Guid Id, string Label)> _receipts = [];
    private readonly Dictionary<(Guid, string), int> _tries = [];

    public required TestHub Hub { get; init; }
    public required HubClient Client { get; init; }
    public string Dir { get; } = Directory.CreateTempSubdirectory("ns-cmd-").FullName;
    public FakeClock Clock { get; } = new();
    public FakeUi Ui { get; } = new();
    public List<OverlayView> Changes { get; } = [];
    public OutcomeStore Outcomes { get; set; } = null!;
    public OverlayLease Overlay { get; set; } = null!;
    public CommandProcessor Processor { get; set; } = null!;
    // Kvitansiya yorlig'i va shu buyruq/yorliq uchun urinish raqami (1 dan) bo'yicha javob statusi (null: 204).
    public Func<string, int, int?>? Fail { get; set; }
    // Hub vaqti (muddatni tekshirish uchun): sinov uni almashtirib, ko'rsatish oldidan to'xtatishni taqlid qila oladi.
    public Func<long> HubTime { get; set; } = () => Now;

    public static Rig Create(IFileDelivery? files = null)
    {
        Rig? rig = null;
        var ca = TestCa.Create("Rig CA");
        var hub = new TestHub(ca.Issue("localhost"), r => rig!.Reply(r));
        var key = DeviceKey.Generate().Key;
        var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        rig = new Rig { Hub = hub, Client = client };
        rig.Open(files);
        return rig;
    }

    // Jarayon qayta ishga tushganini taqlid qiladi: holat fayllari saqlanadi, qolgani yangidan quriladi.
    public void Open(IFileDelivery? files = null)
    {
        Outcomes = new OutcomeStore(Path.Combine(Dir, "outcomes.json"));
        Overlay = new OverlayLease(Clock, Path.Combine(Dir, "overlay.json"), view => { lock (_gate) Changes.Add(view); });
        Processor = new CommandProcessor(Client, Outcomes, Overlay, Ui, files, () => HubTime(), TimeSpan.FromMilliseconds(1), () => Now);
    }

    private TestReply Reply(TestRequest r)
    {
        var parts = r.Path.Split('/');
        if (r.Method != "POST" || parts is not ["", "api", "v1", "device", "commands", var id, "receipt"]) return new TestReply(404, []);
        using var body = JsonDocument.Parse(r.Body);
        var status = body.RootElement.GetProperty("status").GetString()!;
        var label = status == "failed" ? $"failed:{body.RootElement.GetProperty("reason").GetString()}" : status;
        var guid = Guid.Parse(id);
        int attempt;
        lock (_gate) attempt = _tries[(guid, label)] = _tries.GetValueOrDefault((guid, label)) + 1;
        if (Fail?.Invoke(label, attempt) is { } code) return TestReply.Json(code, "{\"error\":{\"code\":\"x\",\"message\":\"x\"}}");
        lock (_gate) _receipts.Add((guid, label));
        return new TestReply(204, []);
    }

    // Hub qabul qilgan kvitansiyalar (2xx), qabul tartibida.
    public List<string> Statuses(Guid id)
    {
        lock (_gate) return _receipts.Where(r => r.Id == id).Select(r => r.Label).ToList();
    }

    public int Attempts(Guid id)
    {
        lock (_gate) return _tries.Where(t => t.Key.Item1 == id).Sum(t => t.Value);
    }

    public int Requests => Hub.Requests.Count;

    // `payload` JSON matni; `expiresInMs` null bo'lsa expiresAt umuman yuborilmaydi.
    public static JsonElement Command(string type, string sequence, string payload = "{}", long? expiresInMs = 60_000, string? expiresAt = null)
    {
        var id = $"00000000-0000-4000-8000-{Interlocked.Increment(ref _counter):D12}";
        var expires = expiresAt ?? (expiresInMs is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(Now + ms).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'") : null);
        var text = $$"""{"commandId":"{{id}}","sequence":"{{sequence}}","targetDeviceId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","lessonId":"{{Checks.Lesson}}","issuedAt":"2026-11-02T08:00:00.000Z",{{(expires == null ? "" : $"\"expiresAt\":\"{expires}\",")}}"type":"{{type}}","payload":{{payload}}}""";
        return JsonDocument.Parse(text).RootElement.Clone();
    }

    public static Guid IdOf(JsonElement command) => Guid.Parse(command.GetProperty("commandId").GetString()!);

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await Hub.DisposeAsync();
        try { Directory.Delete(Dir, true); } catch (IOException) { }
    }
}

internal static class Checks
{
    public static readonly Guid Lesson = Guid.Parse("7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a");
    public static readonly Guid OtherLesson = Guid.Parse("1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5");

    public static async Task<T> Eventually<T>(Func<T?> probe, string name, int ms = 8_000) where T : class
    {
        var deadline = Environment.TickCount64 + ms;
        for (;;)
        {
            if (probe() is { } value) return value;
            if (Environment.TickCount64 > deadline) throw new InvalidOperationException($"YIQILDI: {name} (vaqtida bajarilmadi)");
            await Task.Delay(10);
        }
    }

    public static async Task Eventually(Func<bool> probe, string name, int ms = 8_000)
    {
        await Eventually(() => probe() ? "ok" : null, name, ms);
        Console.WriteLine($"OK {name}");
    }
}

internal static class CommandChecks
{
    private static readonly string[] AckOk = ["acknowledged", "succeeded"];
    private static readonly string[] AckError = ["acknowledged", "failed:error"];
    private static readonly string[] AckUnsupported = ["acknowledged", "failed:unsupported"];

    public static async Task RunAsync()
    {
        await Message();
        await PendingMessage();
        await PresentationFailure();
        await Shutdown();
        await ShutdownAtAck();
        await Expiry();
        await UnlockInBatch();
        await Redelivery();
        await Ordering();
        await MalformedAndUnknown();
        await Receipts();
        await FileDelivery();
        Outcomes();
    }

    private static async Task Message()
    {
        await using var rig = Rig.Create();
        var cmd = Rig.Command("message.show", "5", """{"text":"Daftarlarni oching"}""");
        var id = Rig.IdOf(cmd);
        await rig.Processor.HandleBatchAsync([cmd], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.True(rig.Ui.Messages.SequenceEqual(["Daftarlarni oching"]), "xabar ko'rsatiladi");
        Check.True(rig.Statuses(id).SequenceEqual(AckOk), "xabar: acknowledged, so'ng succeeded");
        Check.Eq(rig.Outcomes.Get(id), Outcome.Succeeded, "natija saqlanadi");
        Check.True(!rig.Outcomes.Pending().Any(), "yakuniy kvitansiya qabul qilingach navbat bo'sh");
    }

    // Kadr tasdig'ini kutayotgan xabar paketni ham, keyingi pull'ni ham ushlab turmaydi va ikkinchi marta ochilmaydi.
    private static async Task PendingMessage()
    {
        await using var rig = Rig.Create();
        var confirm = new TaskCompletionSource<bool>();
        var shows = 0;
        rig.Ui.Show = (_, _, _, _) => { Interlocked.Increment(ref shows); return confirm.Task; };
        var cmd = Rig.Command("message.show", "1", """{"text":"Salom"}""");
        var id = Rig.IdOf(cmd);
        await Task.WhenAll(rig.Processor.HandleBatchAsync([cmd, Rig.Command("overlay.lock", "2")], CancellationToken.None), rig.Processor.HandleBatchAsync([cmd], CancellationToken.None));
        Check.Eq(shows, 1, "kutilayotgan xabar bir marta ochiladi");
        Check.True(rig.Overlay.View.Locked, "xabar kutilayotganda keyingi buyruq (lock) bajariladi");
        await rig.Processor.HandleBatchAsync([cmd, Rig.Command("overlay.unlock", "3")], CancellationToken.None);
        Check.True(!rig.Overlay.View.Locked, "xabar kutilayotganda unlock ham bajariladi");
        Check.True(rig.Statuses(id).SequenceEqual(["acknowledged"]), "kadr tasdig'igacha faqat acknowledged");
        Check.True(rig.Outcomes.Get(id) is null, "kadr tasdig'igacha natija yo'q");
        confirm.SetResult(true);
        await rig.Processor.DrainAsync();
        Check.True(rig.Statuses(id).SequenceEqual(AckOk), "tasdiqdan keyin succeeded");
        Check.True(!rig.Outcomes.Pending().Any(), "natija tasdiqlandi");
    }

    private static async Task PresentationFailure()
    {
        await using var rig = Rig.Create();
        rig.Ui.Show = (_, _, _, _) => throw new InvalidOperationException("closed");
        var cmd = Rig.Command("message.show", "1", """{"text":"Salom"}""");
        await rig.Processor.HandleBatchAsync([cmd], CancellationToken.None);
        await rig.Processor.DrainAsync();
        await rig.Processor.HandleBatchAsync([cmd], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.Eq(rig.Ui.Messages.Count, 1, "chizish xatosi: qayta yetkazishda yangi oyna ochilmaydi");
        Check.True(rig.Statuses(Rig.IdOf(cmd)).SequenceEqual(["acknowledged", "failed:error", "failed:error"]), "chizish xatosi: failed/error, qayta yetkazishda faqat kvitansiya");

        await using var denied = Rig.Create();
        denied.Ui.Show = (_, _, _, _) => Task.FromResult(false);
        var noUi = Rig.Command("message.show", "1", """{"text":"Salom"}""");
        await denied.Processor.HandleBatchAsync([noUi], CancellationToken.None);
        await denied.Processor.DrainAsync();
        Check.True(denied.Statuses(Rig.IdOf(noUi)).SequenceEqual(AckError), "UI yo'q (false): failed/error");
    }

    // Agent to'xtaganda xabar ko'rsatilayotgan bo'lsa natija failed/error bo'lib diskda qoladi; keyingi ishga tushishda faqat shu yuboriladi.
    private static async Task Shutdown()
    {
        await using var rig = Rig.Create();
        using var stop = new CancellationTokenSource();
        var shown = new TaskCompletionSource();
        rig.Ui.Show = async (_, _, _, ct) =>
        {
            shown.SetResult();
            await Task.Delay(Timeout.Infinite, ct);
            return true;
        };
        var cmd = Rig.Command("message.show", "1", """{"text":"Salom"}""");
        var id = Rig.IdOf(cmd);
        await rig.Processor.HandleBatchAsync([cmd], stop.Token);
        await shown.Task;
        await stop.CancelAsync();
        await rig.Processor.DrainAsync();
        Check.True(rig.Statuses(id).SequenceEqual(["acknowledged"]), "to'xtatish: yakuniy kvitansiya yuborilmaydi");
        rig.Open();
        Check.True(rig.Outcomes.Pending().SequenceEqual([id]), "to'xtatish: natija qayta ochilgandan keyin ham yuborilmagan");
        await rig.Processor.FlushReceiptsAsync(CancellationToken.None);
        await rig.Processor.FlushReceiptsAsync(CancellationToken.None);
        Check.True(rig.Statuses(id).SequenceEqual(AckError), "keyingi ishga tushishda failed/error bir marta yuboriladi");
        Check.Eq(rig.Ui.Messages.Count, 1, "xabar qayta ko'rsatilmaydi");
    }

    // Ack hub tomonidan qabul qilingan, lekin oyna ochilishidan oldin agent to'xtatilgan: oyna ochilmaydi, natija diskda qoladi.
    private static async Task ShutdownAtAck()
    {
        await using var rig = Rig.Create();
        using var stop = new CancellationTokenSource();
        rig.HubTime = () =>
        {
            stop.Cancel();
            return Rig.Now;
        };
        var cmd = Rig.Command("message.show", "1", """{"text":"Salom"}""");
        var id = Rig.IdOf(cmd);
        await rig.Processor.HandleBatchAsync([cmd], stop.Token);
        await rig.Processor.DrainAsync();
        Check.True(rig.Statuses(id).SequenceEqual(["acknowledged"]) && rig.Ui.Messages.Count == 0, "ack'dan keyin to'xtatish: oyna ochilmaydi, yakuniy kvitansiya yuborilmaydi");
        rig.HubTime = () => Rig.Now;
        rig.Open();
        Check.Eq(rig.Outcomes.Get(id), Outcome.Error, "ack'dan keyin to'xtatish: failed/error diskda");
        await rig.Processor.FlushReceiptsAsync(CancellationToken.None);
        await rig.Processor.FlushReceiptsAsync(CancellationToken.None);
        Check.True(rig.Statuses(id).SequenceEqual(AckError) && rig.Ui.Messages.Count == 0, "keyingi ishga tushishda failed/error bir marta yuboriladi, oyna ochilmaydi");
    }

    private static async Task Expiry()
    {
        await using var rig = Rig.Create();
        rig.Ui.Show = async (_, _, _, ct) =>
        {
            await Task.Delay(Timeout.Infinite, ct);
            return true;
        };
        var past = Rig.Command("message.show", "1", """{"text":"x"}""", expiresInMs: 0);
        var soon = Rig.Command("message.show", "2", """{"text":"y"}""", expiresInMs: 80);
        var missing = Rig.Command("message.show", "3", """{"text":"z"}""", expiresInMs: null);
        var malformed = Rig.Command("message.show", "4", """{"text":"w"}""", expiresAt: "2100");
        await rig.Processor.HandleBatchAsync([past, soon, missing, malformed], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.True(rig.Ui.Messages.SequenceEqual(["y"]), "muddati o'tgan, yo'q va buzuq expiresAt oyna ochmaydi");
        foreach (var c in new[] { past, soon, missing, malformed })
            Check.True(rig.Statuses(Rig.IdOf(c)).SequenceEqual(AckError), $"muddat: {c.GetProperty("payload").GetProperty("text")} acknowledged, failed/error");

        await using var late = Rig.Create();
        late.Ui.Show = (_, _, _, _) => Task.FromResult(true);
        var lasting = Rig.Command("message.show", "1", """{"text":"x"}""", expiresInMs: 60_000);
        await late.Processor.HandleBatchAsync([lasting], CancellationToken.None);
        await late.Processor.DrainAsync();
        Check.True(late.Statuses(Rig.IdOf(lasting)).SequenceEqual(AckOk), "muddati o'tmagan xabar succeeded");
    }

    // Qayta ulanishda hub eski lock'ni ham, uni bekor qilgan unlock'ni ham bir paketda beradi.
    private static async Task UnlockInBatch()
    {
        await using var rig = Rig.Create();
        var lockCmd = Rig.Command("overlay.lock", "9", """{"message":"eski"}""");
        var unlock = Rig.Command("overlay.unlock", "10");
        await rig.Processor.HandleBatchAsync([unlock, lockCmd], CancellationToken.None);
        Check.True(!rig.Changes.Any(v => v.Locked), "keyingi unlock bekor qilgan lock hech qachon ko'rinmaydi");
        Check.True(rig.Statuses(Rig.IdOf(lockCmd)).SequenceEqual(AckOk), "bekor qilingan lock succeeded bo'ladi");
        Check.True(rig.Statuses(Rig.IdOf(unlock)).SequenceEqual(AckOk), "unlock succeeded");

        await using var after = Rig.Create();
        await after.Processor.HandleBatchAsync([Rig.Command("overlay.unlock", "9"), Rig.Command("overlay.lock", "10")], CancellationToken.None);
        Check.True(after.Overlay.View.Locked, "unlock'dan keyingi lock qo'llanadi");

        await using var wrong = Rig.Create();
        await wrong.Processor.HandleBatchAsync([Rig.Command("overlay.unlock", "9", """{"surprise":true}"""), Rig.Command("overlay.lock", "10")], CancellationToken.None);
        Check.True(wrong.Overlay.View.Locked, "yaroqsiz payloadli unlock lock'ni bekor qilmaydi");
    }

    private static async Task Redelivery()
    {
        await using var rig = Rig.Create();
        var cmd = Rig.Command("message.show", "5", """{"text":"Salom"}""");
        Check.True(await rig.Processor.HandleBatchAsync([cmd], CancellationToken.None), "yangi xabar: paket ish bilan qaytadi");
        await rig.Processor.DrainAsync();
        Check.True(!await rig.Processor.HandleBatchAsync([cmd], CancellationToken.None), "qayta yetkazilgan buyruq: paket ta'sirsiz");
        await rig.Processor.DrainAsync();
        Check.True(rig.Ui.Messages.SequenceEqual(["Salom"]), "qayta yetkazilgan buyruq ikki marta bajarilmaydi");
        Check.True(rig.Statuses(Rig.IdOf(cmd)).SequenceEqual(["acknowledged", "succeeded", "succeeded"]), "qayta yetkazishda faqat yakuniy kvitansiya yuboriladi");

        var failed = Rig.Command("message.show", "6", """{"text":""}""");
        await rig.Processor.HandleBatchAsync([failed], CancellationToken.None);
        await rig.Processor.DrainAsync();
        await rig.Processor.HandleBatchAsync([failed], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.True(rig.Statuses(Rig.IdOf(failed)).SequenceEqual(["acknowledged", "failed:error", "failed:error"]), "qayta yetkazilgan xato natija takrorlanadi");

        // Jarayon qayta ishga tushsa ham (natija fayldan o'qiladi): lock qayta qo'llanmaydi, faqat kvitansiya yuboriladi.
        var locked = Rig.Command("overlay.lock", "7", """{"message":"Diqqat"}""");
        await rig.Processor.HandleBatchAsync([locked], CancellationToken.None);
        Check.True(rig.Overlay.View.Locked, "lock qo'llandi");
        rig.Open();
        await rig.Processor.HandleBatchAsync([locked], CancellationToken.None);
        Check.True(rig.Statuses(Rig.IdOf(locked)).SequenceEqual(["acknowledged", "succeeded", "succeeded"]), "qayta ochilgan OutcomeStore: natija qayta bajarilmaydi, faqat yuboriladi");
        Check.True(!rig.Overlay.View.Locked, "qayta ochilgan overlay bo'sh: lock qayta qo'llanmadi");
    }

    private static async Task Ordering()
    {
        await using var rig = Rig.Create();
        var ten = Rig.Command("overlay.lock", "10", """{"message":"ten"}""");
        var nine = Rig.Command("overlay.lock", "9", """{"message":"nine"}""");
        var twenty = Rig.Command("overlay.unlock", "20");
        await rig.Processor.HandleBatchAsync([twenty, ten, nine], CancellationToken.None);
        var order = rig.Hub.Requests.Select(r => r.Path.Split('/')[^2]).Where(p => p.Length == 36).ToList();
        var expected = new[] { nine, ten, twenty }.SelectMany(c => new[] { Rig.IdOf(c), Rig.IdOf(c) }).Select(g => g.ToString()).ToList();
        Check.True(order.SequenceEqual(expected), "buyruqlar sequence bo'yicha son sifatida tartiblanadi (9 < 10 < 20)");
        Check.Eq(rig.Overlay.View, new OverlayView(false, null, Checks.Lesson), "oxirgi holat unlock");

        await using var stale = Rig.Create();
        stale.Overlay.ApplyCommand("overlay.lock", "10", Checks.Lesson, "Diqqat");
        var old = Rig.Command("overlay.unlock", "9");
        await stale.Processor.HandleBatchAsync([old], CancellationToken.None);
        Check.True(stale.Statuses(Rig.IdOf(old)).SequenceEqual(AckOk), "eskirgan overlay buyrug'i succeeded");
        Check.Eq(stale.Overlay.View, new OverlayView(true, "Diqqat", Checks.Lesson), "eskirgan buyruq overlay'ni o'zgartirmaydi");
    }

    private static async Task MalformedAndUnknown()
    {
        await using var rig = Rig.Create();
        var bad = new[]
        {
            Rig.Command("message.show", "5", "{}"),
            Rig.Command("message.show", "6", """{"text":"a","extra":1}"""),
            Rig.Command("message.show", "7", """{"text":""}"""),
            Rig.Command("overlay.lock", "8", """{"message":123}"""),
            Rig.Command("overlay.lock", "9", $$"""{"message":"{{new string('a', 201)}}"}"""),
            Rig.Command("overlay.unlock", "10", """{"surprise":true}"""),
        };
        await rig.Processor.HandleBatchAsync(bad, CancellationToken.None);
        await rig.Processor.DrainAsync();
        foreach (var c in bad) Check.True(rig.Statuses(Rig.IdOf(c)).SequenceEqual(AckError), $"yaroqsiz payload ({c.GetProperty("type")} #{c.GetProperty("sequence")}): failed/error");
        Check.True(rig.Ui.Messages.Count == 0 && !rig.Overlay.View.Locked, "yaroqsiz payload hech narsa bajarmaydi");

        var unknown = Rig.Command("screen.capture", "11", """{"anything":1}""");
        var noFiles = Rig.Command("file.deliver", "12", """{"fileId":"x"}""");
        await rig.Processor.HandleBatchAsync([unknown, noFiles], CancellationToken.None);
        Check.True(rig.Statuses(Rig.IdOf(unknown)).SequenceEqual(AckUnsupported), "noma'lum tur: unsupported");
        Check.True(rig.Statuses(Rig.IdOf(noFiles)).SequenceEqual(AckUnsupported), "fayl qabul qilgichsiz file.deliver: unsupported");

        await using var ignored = Rig.Create();
        string[] junk = ["null", "\"x\"", """{"type":"message.show"}""", """{"commandId":"nope","sequence":"1"}""",
            """{"commandId":"00000000-0000-4000-8000-000000000001","sequence":"1\n","lessonId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","type":"overlay.unlock","payload":{}}""",
            """{"commandId":"00000000-0000-4000-8000-000000000001","sequence":"١","lessonId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","type":"overlay.unlock","payload":{}}""",
            """{"commandId":"00000000-0000-4000-8000-000000000001","sequence":"1","lessonId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","type":"overlay.unlock","payload":[]}""",
            """{"commandId":"00000000-0000-0000-8000-000000000001","sequence":"1","lessonId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","type":"overlay.unlock","payload":{}}"""];
        await ignored.Processor.HandleBatchAsync(junk.Select(j => JsonDocument.Parse(j).RootElement.Clone()).ToList(), CancellationToken.None);
        Check.Eq(ignored.Requests, 0, "tanib bo'lmaydigan yozuvlar jim tashlanadi");
    }

    private static async Task Receipts()
    {
        await using var refused = Rig.Create();
        refused.Fail = (_, _) => 409;
        var cancelled = Rig.Command("message.show", "5", """{"text":"Bekor qilingan"}""");
        Check.True(!await refused.Processor.HandleBatchAsync([cancelled], CancellationToken.None), "rad etilgan ack: paket ta'sirsiz deb qaytadi");
        await refused.Processor.DrainAsync();
        Check.True(refused.Ui.Messages.Count == 0 && refused.Outcomes.Get(Rig.IdOf(cancelled)) is null, "ack rad etilgan buyruq bajarilmaydi");
        Check.Eq(refused.Attempts(Rig.IdOf(cancelled)), 1, "4xx qayta urinilmaydi");

        await using var lost = Rig.Create();
        lost.Fail = (label, attempt) => label == "succeeded" && attempt <= 2 ? 503 : null;
        var cmd = Rig.Command("message.show", "5", """{"text":"Salom"}""");
        Check.True(await lost.Processor.HandleBatchAsync([cmd], CancellationToken.None), "yangi buyruq qabul qilindi: paket ish bilan qaytadi");
        await lost.Processor.DrainAsync();
        Check.True(lost.Ui.Messages.SequenceEqual(["Salom"]), "yo'qolgan kvitansiya: buyruq bir marta bajariladi");
        Check.True(lost.Statuses(Rig.IdOf(cmd)).SequenceEqual(AckOk), "yo'qolgan yakuniy kvitansiya qayta yuboriladi");
        Check.Eq(lost.Attempts(Rig.IdOf(cmd)), 4, "1 ack + 3 urinish");

        await using var down = Rig.Create();
        down.Fail = (_, _) => 503;
        var undelivered = Rig.Command("message.show", "5", """{"text":"Salom"}""");
        var thrown = await Check.ThrowsAsync<HubException>(() => down.Processor.HandleBatchAsync([undelivered], CancellationToken.None), "ack yetmasa paket xato bilan to'xtaydi");
        Check.Eq(thrown.Status, 503, "ack xatosi hub xatosi");
        Check.Eq(down.Attempts(Rig.IdOf(undelivered)), 3, "ack 3 marta urinadi");
        Check.True(down.Ui.Messages.Count == 0 && down.Outcomes.Get(Rig.IdOf(undelivered)) is null, "yetmagan ack: buyruq bajarilmaydi, hub qayta beradi");

        // Final kvitansiya yetmasa natija navbatda qoladi va keyingi flush yuboradi.
        await using var flaky = Rig.Create();
        flaky.Fail = (label, _) => label == "succeeded" ? 503 : null;
        var lockCmd = Rig.Command("overlay.lock", "1");
        await Check.ThrowsAsync<HubException>(() => flaky.Processor.HandleBatchAsync([lockCmd], CancellationToken.None), "yakuniy kvitansiya yetmasa xato");
        Check.True(flaky.Outcomes.Pending().SequenceEqual([Rig.IdOf(lockCmd)]), "yuborilmagan natija navbatda");
        flaky.Fail = null;
        await flaky.Processor.FlushReceiptsAsync(CancellationToken.None);
        Check.True(!flaky.Outcomes.Pending().Any() && flaky.Statuses(Rig.IdOf(lockCmd)).SequenceEqual(AckOk), "flush navbatdagi natijani yuboradi");
    }

    private static async Task FileDelivery()
    {
        var finish = new TaskCompletionSource<string>();
        var delivery = new ScriptedDelivery(_ => finish.Task);
        await using var rig = Rig.Create(delivery);
        var file = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        var fileId = Rig.IdOf(file);
        await rig.Processor.HandleBatchAsync([file, Rig.Command("message.show", "2", """{"text":"keyingisi"}""")], CancellationToken.None);
        await Checks.Eventually(() => rig.Ui.Messages.Count == 1, "fayl yuklanayotganda xabar ko'rsatiladi");
        Check.True(rig.Ui.Messages.SequenceEqual(["keyingisi"]), "fayl yuklanayotganda keyingi buyruq kutmaydi");
        Check.True(rig.Statuses(fileId).SequenceEqual(["acknowledged"]), "fayl: yuklash tugamaguncha faqat ack");
        await rig.Processor.HandleBatchAsync([file], CancellationToken.None);
        Check.Eq(delivery.Calls, 1, "yuklanayotgan fayl qayta yetkazilsa ikkinchi marta boshlanmaydi");
        finish.SetResult("Vazifa.docx");
        await rig.Processor.DrainAsync();
        Check.True(rig.Ui.Notices.SequenceEqual([new StudentNotice(NoticeKind.FileReceived, "Vazifa.docx")]), "fayl saqlangani bildiriladi");
        Check.Eq(rig.Statuses(fileId).Last(), "succeeded", "fayl: succeeded");
        await rig.Processor.HandleBatchAsync([file], CancellationToken.None);
        Check.Eq(delivery.Calls, 1, "yetkazilgan fayl qayta yuklanmaydi");

        var calls = 0;
        await using var transient = Rig.Create(new ScriptedDelivery(_ => ++calls == 1 ? throw new TransientDeliveryException("down") : Task.FromResult("a.txt")));
        var again = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await transient.Processor.HandleBatchAsync([again], CancellationToken.None);
        await transient.Processor.DrainAsync();
        Check.True(transient.Statuses(Rig.IdOf(again)).SequenceEqual(["acknowledged"]) && transient.Outcomes.Get(Rig.IdOf(again)) is null, "vaqtinchalik xato: natija yozilmaydi");
        await transient.Processor.HandleBatchAsync([again], CancellationToken.None);
        await transient.Processor.DrainAsync();
        Check.Eq(calls, 2, "vaqtinchalik xato: qayta yetkazishda yuklash takrorlanadi");
        Check.Eq(transient.Statuses(Rig.IdOf(again)).Last(), "succeeded", "takroriy yuklash succeeded");

        foreach (var kind in new[] { HubErrorKind.Network, HubErrorKind.Timeout })
        {
            var raw = 0;
            await using var hubFailure = Rig.Create(new ScriptedDelivery(_ => ++raw == 1 ? throw new HubException(kind, null, null, null) : Task.FromResult("b.txt")));
            var cmdRaw = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
            await hubFailure.Processor.HandleBatchAsync([cmdRaw], CancellationToken.None);
            await hubFailure.Processor.DrainAsync();
            Check.True(hubFailure.Statuses(Rig.IdOf(cmdRaw)).SequenceEqual(["acknowledged"]) && hubFailure.Outcomes.Get(Rig.IdOf(cmdRaw)) is null, $"yuklashda xom HubException ({kind}): natija yozilmaydi");
            await hubFailure.Processor.HandleBatchAsync([cmdRaw], CancellationToken.None);
            await hubFailure.Processor.DrainAsync();
            Check.True(raw == 2 && hubFailure.Statuses(Rig.IdOf(cmdRaw)).Last() == "succeeded", $"yuklashda xom HubException ({kind}): qayta yetkazishda takrorlanadi");
        }
        await using var http503 = Rig.Create(new ScriptedDelivery(_ => throw new HubException(HubErrorKind.Http, 503, null, null)));
        var cmd503 = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await http503.Processor.HandleBatchAsync([cmd503], CancellationToken.None);
        await http503.Processor.DrainAsync();
        Check.True(http503.Outcomes.Get(Rig.IdOf(cmd503)) is null, "yuklashda hub 5xx: natija yozilmaydi (qayta yetkaziladi)");
        await using var http404 = Rig.Create(new ScriptedDelivery(_ => throw new HubException(HubErrorKind.Http, 404, "not_found", null)));
        var cmd404 = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await http404.Processor.HandleBatchAsync([cmd404], CancellationToken.None);
        await http404.Processor.DrainAsync();
        Check.True(http404.Statuses(Rig.IdOf(cmd404)).SequenceEqual(AckError), "yuklashda hub 404 (doimiy): failed/error");

        await using var full = Rig.Create(new ScriptedDelivery(_ => throw new IOException("disk full", unchecked((int)0x80070070))));
        var big = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await full.Processor.HandleBatchAsync([big], CancellationToken.None);
        await full.Processor.DrainAsync();
        await full.Processor.HandleBatchAsync([big], CancellationToken.None);
        await full.Processor.DrainAsync();
        Check.True(full.Ui.Notices.SequenceEqual([new StudentNotice(NoticeKind.DiskFull)]), "to'lgan disk bir marta bildiriladi");
        Check.True(full.Statuses(Rig.IdOf(big)).SequenceEqual(["acknowledged", "failed:error", "failed:error"]), "to'lgan disk: failed/error, qayta yetkazish so'ralmaydi");

        await using var broken = Rig.Create(new ScriptedDelivery(_ => throw new InvalidDataException("checksum")));
        var bad = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await broken.Processor.HandleBatchAsync([bad], CancellationToken.None);
        await broken.Processor.DrainAsync();
        Check.True(broken.Statuses(Rig.IdOf(bad)).SequenceEqual(AckError) && broken.Ui.Notices.Count == 0, "yuklash xatosi: failed/error");

        // Agent to'xtasa yuklash bekor bo'ladi va natija yozilmaydi: hub qayta beradi.
        using var stop = new CancellationTokenSource();
        var started = new TaskCompletionSource();
        await using var cancelled = Rig.Create(new ScriptedDelivery(async ct =>
        {
            started.SetResult();
            await Task.Delay(Timeout.Infinite, ct);
            return "x";
        }));
        var running = Rig.Command("file.deliver", "1", """{"fileId":"x"}""");
        await cancelled.Processor.HandleBatchAsync([running], stop.Token);
        await started.Task;
        await stop.CancelAsync();
        await cancelled.Processor.DrainAsync();
        Check.True(cancelled.Outcomes.Get(Rig.IdOf(running)) is null && cancelled.Statuses(Rig.IdOf(running)).Count == 1, "to'xtatilgan yuklash natija yozmaydi");
    }

    private static void Outcomes()
    {
        var dir = Directory.CreateTempSubdirectory("ns-outcomes-").FullName;
        var path = Path.Combine(dir, "outcomes.json");
        Guid Id(int n) => Guid.Parse($"00000000-0000-4000-8000-{n:D12}");
        var first = new OutcomeStore(path);
        first.Record(Id(1), Outcome.Succeeded, 1_000);
        first.Record(Id(2), Outcome.Unsupported, 1_001);
        var second = new OutcomeStore(path);
        Check.Eq(second.Get(Id(1)), Outcome.Succeeded, "natijalar qayta ochilganda saqlanadi");
        Check.Eq(second.Get(Id(2)), Outcome.Unsupported, "xato natija sababi bilan saqlanadi");
        Check.True(second.Get(Id(3)) is null, "noma'lum buyruq: natija yo'q");
        Check.True(second.Pending().SequenceEqual([Id(1), Id(2)]), "yuborilmagan natijalar qabul tartibida");

        second.Record(Id(1), Outcome.Error, 2_000);
        Check.Eq(second.Get(Id(1)), Outcome.Error, "qayta yozish natijani almashtiradi");
        Check.True(second.Pending().SequenceEqual([Id(2), Id(1)]), "qayta yozilgan natija vaqt bo'yicha qayta tartiblanadi");

        var pruned = new OutcomeStore(Path.Combine(dir, "pruned.json"));
        const long Hour = 3_600_000;
        pruned.Record(Id(1), Outcome.Succeeded, 1_000);
        pruned.Settle(Id(1), 1_000);
        pruned.Record(Id(2), Outcome.Succeeded, 1_000 + 24 * Hour - 1);
        Check.Eq(pruned.Get(Id(1)), Outcome.Succeeded, "24 soatdan eski yozuv keyingi tasdiqqacha turadi");
        pruned.Record(Id(3), Outcome.Succeeded, 1_000 + 24 * Hour + 1);
        pruned.Settle(Id(3), 1_000 + 24 * Hour + 1);
        Check.True(pruned.Get(Id(1)) is null, "tasdiqlangan 24 soatdan eski natija o'chadi");
        Check.True(pruned.Pending().SequenceEqual([Id(2)]) && pruned.Get(Id(2)) is not null, "yuborilmagan natija o'chmaydi");

        var many = new OutcomeStore(Path.Combine(dir, "many.json"));
        for (var i = 0; i < 1_005; i++)
        {
            many.Record(Id(i), Outcome.Succeeded, 10_000 + i);
            many.Settle(Id(i), 10_000 + i);
        }
        Check.True(many.Get(Id(4)) is null && many.Get(Id(5)) is not null && many.Get(Id(1004)) is not null, "faqat oxirgi 1000 ta tasdiqlangan natija qoladi");

        var pending = new OutcomeStore(Path.Combine(dir, "pending.json"));
        for (var i = 0; i < 40; i++) pending.Record(Id(i), Outcome.Succeeded, i);
        Check.Eq(pending.Pending().Count(), 32, "bir flush'da 32 tagacha");

        File.WriteAllText(Path.Combine(dir, "broken.json"), "{ bu json emas");
        Check.True(new OutcomeStore(Path.Combine(dir, "broken.json")).Get(Id(1)) is null, "buzilgan fayl bo'sh holat sifatida o'qiladi");
        File.WriteAllText(Path.Combine(dir, "odd.json"), """{"seq":1,"outcomes":[{"id":"00000000-0000-4000-8000-000000000001","status":"failed","reason":"bogus","at":1,"pending":true,"seq":1}]}""");
        Check.True(new OutcomeStore(Path.Combine(dir, "odd.json")).Get(Id(1)) is null, "noma'lum sabab bilan yozuv tashlanadi");
        Directory.Delete(dir, true);
    }
}

internal sealed class ScriptedDelivery(Func<CancellationToken, Task<string>> receive) : IFileDelivery
{
    public int Calls;

    public Task<string> ReceiveAsync(Guid commandId, JsonElement payload, CancellationToken ct)
    {
        Interlocked.Increment(ref Calls);
        return receive(ct);
    }
}
