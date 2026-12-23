using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using NetSchool.Device;

// Hub o'rnini bosuvchi: heartbeat, long-poll, capability, kvitansiya va yordam so'rovi uchlari.
internal sealed class HubSim
{
    private readonly Lock _gate = new();
    private readonly List<string> _log = [];
    private readonly List<long> _times = [];
    private readonly List<(Guid Id, string Label)> _receipts = [];
    private readonly List<string> _capabilities = [];
    public const string NoLesson = """{"heartbeatIntervalSeconds":10,"lesson":null}""";

    public static string LessonJson(bool locked, string? sequence, int lease = 120, string help = "null", Guid? show = null)
    {
        var overlay = $$$"""{"locked":{{{(locked ? "true" : "false")}}},"sequence":{{{(sequence == null ? "null" : $"\"{sequence}\"")}}},"leaseExpiresAt":"2026-11-02T08:02:00.000Z","leaseSeconds":{{{lease}}}}""";
        return $$$"""{"heartbeatIntervalSeconds":10,"lesson":{"id":"{{{Checks.Lesson}}}","overlay":{{{overlay}}},"thumbnails":{"intervalMs":1000,"maxWidth":480},"helpRequest":{{{help}}},"show":{{{(show is { } id ? $"\"{id}\"" : "null")}}}}}""";
    }

    // Hub `sent` buyruqlarni har so'rovda darhol qayta beradi (kvitansiya qabul qilinmaguncha).
    public ConcurrentQueue<string> Redeliver { get; } = new();
    // Kvitansiyaga beriladigan status (null: 204).
    public Func<int?> ReceiptStatus { get; set; } = () => null;
    // Hub `wait` ni e'tiborsiz qoldirib bo'sh javobni darhol qaytaradi.
    public bool InstantEmpty { get; set; }
    public Func<TestReply> Heartbeat { get; set; } = () => TestReply.Json(200, NoLesson);
    public ConcurrentQueue<string> Commands { get; } = new();
    // Heartbeat so'rovlarining yo'li (so'rov satri bilan): `?recording=visible-lesson` tekshiriladi.
    public ConcurrentQueue<string> HeartbeatPaths { get; } = new();

    // Ko'rsatuv yo'llari (`/device/show/status`, `/device/show[?showId=]`); sukut bo'yicha `409 not_showing`. So'rov yo'llari `ShowPaths` da.
    public Func<TestReply> ShowStatus { get; set; } = () => NotShowing;
    public Func<string, TestReply> ShowAccess { get; set; } = _ => NotShowing;
    public ConcurrentQueue<string> ShowPaths { get; } = new();
    public static TestReply NotShowing => TestReply.Json(409, """{"error":{"code":"conflict","message":"Nothing is being shown","reason":"not_showing"}}""");
    // Poll uchun maxsus javob (null: odatdagi). Uzilishdan keyingi tartib sinovlari poll'ni yiqitadi.
    public Func<TestReply?> PollFault { get; set; } = () => null;

    public List<string> Log { get { lock (_gate) return [.. _log]; } }
    // `Log[i]` yozilgan vaqt (Stopwatch ms): reconnect sinovlari so'rovlar orasidagi kechikishni o'lchaydi.
    public List<long> Times { get { lock (_gate) return [.. _times]; } }
    public List<string> Capabilities { get { lock (_gate) return [.. _capabilities]; } }
    public List<(Guid Id, string Label)> Receipts { get { lock (_gate) return [.. _receipts]; } }
    public int Count(string prefix) => Log.Count(l => l.StartsWith(prefix, StringComparison.Ordinal));
    public List<string> Statuses(Guid id) => Receipts.Where(r => r.Id == id).Select(r => r.Label).ToList();

    public TestReply Reply(TestRequest r)
    {
        var reply = Route(r);
        lock (_gate)
        {
            _log.Add($"{r.Method} {r.Path.Split('?')[0]} {reply.Status}");
            _times.Add(System.Diagnostics.Stopwatch.GetTimestamp() * 1000 / System.Diagnostics.Stopwatch.Frequency);
        }
        return reply;
    }

    private TestReply Route(TestRequest r)
    {
        var path = r.Path.Split('?')[0];
        switch (r.Method, path)
        {
            case ("POST", "/api/v1/device/heartbeat"):
                HeartbeatPaths.Enqueue(r.Path);
                return Heartbeat();
            case ("GET", "/api/v1/device/commands"):
                if (PollFault() is { } fault) return fault;
                var batch = new List<string>(Redeliver);
                while (Commands.TryDequeue(out var text)) batch.Add(text);
                var body = TestReply.Json(200, $$"""{"commands":[{{string.Join(',', batch)}}]}""");
                // Long-poll: bo'sh javob biroz kechikadi.
                return batch.Count == 0 && !InstantEmpty ? body with { DelayMs = 400 } : body;
            case ("GET", "/api/v1/device/show/status"):
                ShowPaths.Enqueue(r.Path);
                return ShowStatus();
            case ("GET", "/api/v1/device/show"):
                ShowPaths.Enqueue(r.Path);
                return ShowAccess(r.Path);
            case ("PUT", "/api/v1/device/capabilities"):
                lock (_gate) _capabilities.Add(Encoding.UTF8.GetString(r.Body));
                return new TestReply(204, []);
            case ("POST", "/api/v1/device/help-request"):
                return TestReply.Json(200, $$"""{"id":"00000000-0000-4000-8000-0000000000aa","lessonId":"{{Checks.Lesson}}","deviceId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","raisedAt":"2026-11-02T08:00:00.000Z","clearedAt":null,"clearReason":null}""");
            case ("DELETE", "/api/v1/device/help-request"): return new TestReply(204, []);
        }
        var parts = path.Split('/');
        if (r.Method == "POST" && parts is ["", "api", "v1", "device", "commands", var id, "receipt"])
        {
            if (ReceiptStatus() is { } refused) return TestReply.Json(refused, """{"error":{"code":"conflict","message":"x"}}""");
            using var body = JsonDocument.Parse(r.Body);
            var status = body.RootElement.GetProperty("status").GetString()!;
            lock (_gate) _receipts.Add((Guid.Parse(id), status == "failed" ? $"failed:{body.RootElement.GetProperty("reason").GetString()}" : status));
            return new TestReply(204, []);
        }
        return new TestReply(404, []);
    }

    public static TestReply Unauthorized() => TestReply.Json(401, """{"error":{"code":"unauthenticated","message":"Unauthenticated"}}""");
}

internal sealed class AgentRig : IAsyncDisposable
{
    public static readonly AgentOptions Fast = new()
    {
        Heartbeat = TimeSpan.FromMilliseconds(40),
        PollWaitSeconds = 1,
        CapabilityCheck = TimeSpan.FromMilliseconds(40),
        OverlayTick = TimeSpan.FromMilliseconds(20),
        ShowTick = TimeSpan.FromMilliseconds(20),
        HeartbeatBackoffMin = TimeSpan.FromMilliseconds(10),
        HeartbeatBackoffMax = TimeSpan.FromMilliseconds(40),
        BackoffMin = TimeSpan.FromMilliseconds(20),
        BackoffMax = TimeSpan.FromMilliseconds(80),
        RejectedProbe = TimeSpan.FromMilliseconds(300),
    };

    public required HubSim Sim { get; init; }
    public required TestHub Hub { get; init; }
    public required HubClient Client { get; init; }
    public required FakeClock Clock { get; init; }
    public required string Dir { get; init; }
    // Qayta ishga tushishni taqlid qilish uchun holat katalogi o'chirilmaydi.
    public bool KeepDir { get; init; }
    public FakeUi Ui { get; } = new();
    public PlatformFacts Facts { get; set; } = new(PlatformKind.Windows, "x64");
    public OverlayLease Overlay { get; private set; } = null!;
    public OutcomeStore Outcomes { get; private set; } = null!;
    public RecordingCache? RecordingCache { get; private set; }
    public Agent Agent { get; private set; } = null!;

    // `pinned`: qurilma ishonadigan CA; berilmasa hub sertifikatini bergan CA.
    public static AgentRig Create(AgentOptions? options = null, string? dir = null, FakeClock? clock = null, TestCa? pinned = null, int dropFirst = 0, bool keepDir = false, Action<OverlayView>? onOverlay = null, IThumbnailStream? thumbnails = null, Recorder? recorder = null, SpoolUploader? upload = null, ICommandSource? source = null, INetworkSignal? network = null, SubmissionQueue? submissions = null, IShowChannel? show = null)
    {
        var sim = new HubSim();
        var ca = TestCa.Create("Agent CA");
        var hub = new TestHub(ca.Issue("localhost"), sim.Reply) { DropFirst = dropFirst };
        var client = new HubClient(hub.Origin, (pinned ?? ca).Pem,
            new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var rig = new AgentRig { Sim = sim, Hub = hub, Client = client, Clock = clock ?? new FakeClock(), Dir = dir ?? Directory.CreateTempSubdirectory("ns-agent-").FullName, KeepDir = keepDir };
        rig.Build(options ?? Fast, onOverlay, thumbnails, recorder, upload, source, network, submissions, show);
        return rig;
    }

    private void Build(AgentOptions options, Action<OverlayView>? onOverlay, IThumbnailStream? thumbnails, Recorder? recorder, SpoolUploader? upload, ICommandSource? source, INetworkSignal? network, SubmissionQueue? submissions, IShowChannel? show)
    {
        Overlay = new OverlayLease(Clock, Path.Combine(Dir, "overlay.json"), onOverlay ?? (_ => { }));
        Outcomes = new OutcomeStore(Path.Combine(Dir, "outcomes.json"));
        var processor = new CommandProcessor(Client, Outcomes, Overlay, Ui, null,
            () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), TimeSpan.FromMilliseconds(5));
        // Yozuvchi bo'lsa boot keshi ham: `keepDir` bilan bir xil `Dir` qayta ishlatilsa qayta ishga tushish taqlid qilinadi.
        RecordingCache = recorder == null ? null : new RecordingCache(Path.Combine(Dir, "recording.json"));
        Agent = new Agent(new AgentDeps(Client, processor, Overlay, Ui, _ => Task.FromResult(Facts)) { Clock = Clock, Thumbnails = thumbnails, Source = source, Recorder = recorder, RecordingUpload = upload, RecordingCache = this.RecordingCache, Submissions = submissions, Network = network, HubTime = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            Show = show == null ? null : new ShowController(new HubShowApi(Client), show, Hub.Origin, () => Overlay.View.Locked, () => Clock.MonotonicMs) }, options);
    }

    public static TestReply HubDown => new(503, []);

    public bool Has(Func<AgentStatus, bool> predicate) => Ui.Statuses.Any(predicate);
    public HubState? Last => Ui.Statuses.LastOrDefault()?.Hub;

    public async ValueTask DisposeAsync()
    {
        await Agent.StopAsync();
        Client.Dispose();
        await Hub.DisposeAsync();
        if (!KeepDir) try { Directory.Delete(Dir, true); } catch (IOException) { }
    }
}

internal static class AgentChecks
{
    public static async Task RunAsync()
    {
        Defaults();
        await Capabilities();
        await Heartbeats();
        await Commands();
        await Rejected();
        await Tls();
        await OfflineLease();
        await FailingUi();
        await FleetSafety();
        await Help();
        await Shutdown();
        await Thumbnails();
    }

    private sealed class FakeStream : IThumbnailStream
    {
        private readonly List<string> _events = [];
        public List<string> Events { get { lock (_events) return [.. _events]; } }
        public void Start(ThumbnailDirective d) { lock (_events) _events.Add($"start {d.IntervalMs}/{d.MaxWidth}"); }
        public void Stop() { lock (_events) _events.Add("stop"); }
    }

    // Companion `agent.ts` miniatura qoidalari: dars yo'riqnomasi, darssiz kuzatuv, dars almashishda Stop->Start, capability, to'xtatish.
    private static async Task Thumbnails()
    {
        var stream = new FakeStream();
        await using var rig = AgentRig.Create(thumbnails: stream);
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Online, "miniatura: online");
        Check.True(stream.Events.All(e => e == "stop") && rig.Ui.Statuses.Last().Thumbnails == "off", "yo'riqnoma yo'q: oqim ishlamaydi, holat off");

        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null));
        await Checks.Eventually(() => stream.Events.Contains("start 1000/480"), "dars yo'riqnomasi oqimni boshlaydi");
        Check.Eq(rig.Ui.Statuses.Last().Thumbnails, "on", "yo'riqnoma bor: holat on");

        var starts = stream.Events.Count(e => e.StartsWith("start", StringComparison.Ordinal));
        var stops = stream.Events.Count(e => e == "stop");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null).Replace(Checks.Lesson.ToString(), Checks.OtherLesson.ToString(), StringComparison.Ordinal));
        await Checks.Eventually(() => stream.Events.Count(e => e == "stop") > stops, "dars almashsa oqim avval to'xtatiladi");
        var after = stream.Events.Skip(stream.Events.FindLastIndex(e => e == "stop")).ToList();
        Check.True(after.Count >= 2 && after[0] == "stop" && after[1] == "start 1000/480", "dars almashishi: Stop, keyin Start");
        Check.True(stream.Events.Count(e => e.StartsWith("start", StringComparison.Ordinal)) > starts, "yangi dars oqimi boshlandi");

        // Dars tugadi, admin kuzatadi: yuqori daraja yo'riqnomasi.
        rig.Sim.Heartbeat = () => TestReply.Json(200, """{"heartbeatIntervalSeconds":10,"lesson":null,"thumbnails":{"intervalMs":2000,"maxWidth":320}}""");
        await Checks.Eventually(() => stream.Events.Contains("start 2000/320"), "darssiz kuzatuv yo'riqnomasi oqimni boshlaydi");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        await Checks.Eventually(() => stream.Events.Last() == "stop" && rig.Ui.Statuses.Last().Thumbnails == "off", "yo'riqnoma yo'qolsa oqim to'xtaydi");

        // Hub aloqasi uzilsa oqim agent tomonidan to'xtatilmaydi (u o'zi qayta ulanadi); to'xtatishda esa to'xtaydi.
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null));
        await Checks.Eventually(() => stream.Events.Last() != "stop", "to'xtatish sinovi: oqim ishlayapti");
        await rig.Agent.StopAsync();
        Check.Eq(stream.Events.Last(), "stop", "Agent.StopAsync oqimni to'xtatadi");

        // Capability `requires_permission` yoki `unsupported`: oqim ochilmaydi, holat sababni aytadi.
        foreach (var (facts, state) in new[]
                 {
                     (new PlatformFacts(PlatformKind.MacOs, "arm64", ScreenAccess: ScreenAccess.Denied), "requires_permission"),
                     (new PlatformFacts(PlatformKind.Linux, "x64", SessionType: SessionKind.Wayland), "unsupported"),
                 })
        {
            var blocked = new FakeStream();
            await using var gated = AgentRig.Create(thumbnails: blocked);
            gated.Facts = facts;
            gated.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null));
            gated.Agent.Start();
            await Checks.Eventually(() => gated.Ui.Statuses.Last().Thumbnails == state && gated.Last == HubState.Online, $"capability {state}: holat {state}");
            await Task.Delay(200);
            Check.True(blocked.Events.All(e => e == "stop"), $"capability {state}: oqim ochilmaydi");
        }

        // Capability tekshiruvi (o'zgarmagan) hub yopgan oqimni qayta ochmaydi: faqat heartbeat yo'riqnomasi ochadi.
        var steady = new FakeStream();
        await using var steadyRig = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) }, thumbnails: steady);
        steadyRig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null));
        steadyRig.Agent.Start();
        await Checks.Eventually(() => steady.Events.Contains("start 1000/480"), "capability sinovi: oqim ochildi");
        var startsBefore = steady.Events.Count(e => e == "start 1000/480");
        await Task.Delay(400);
        Check.Eq(steady.Events.Count(e => e == "start 1000/480"), startsBefore, "o'zgarmagan capability tekshiruvlari (40 ms) oqimni qayta ishga tushirmaydi");

        // Ruxsat keyin berilsa (capability o'zgarsa) oqim ochiladi.
        var late = new FakeStream();
        await using var grant = AgentRig.Create(thumbnails: late);
        grant.Facts = new PlatformFacts(PlatformKind.MacOs, "arm64", ScreenAccess: ScreenAccess.Denied);
        grant.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null));
        grant.Agent.Start();
        await Checks.Eventually(() => grant.Ui.Statuses.Last().Thumbnails == "requires_permission", "ruxsat berilmagan: requires_permission");
        grant.Facts = new PlatformFacts(PlatformKind.MacOs, "arm64", ScreenAccess: ScreenAccess.Granted);
        await Checks.Eventually(() => late.Events.Contains("start 1000/480") && grant.Ui.Statuses.Last().Thumbnails == "on", "ruxsat berilgach oqim boshlanadi");
    }

    private static void Defaults()
    {
        var o = new AgentOptions();
        Check.True(o.Heartbeat == TimeSpan.FromSeconds(10) && o.PollWaitSeconds == 25 && o.CapabilityCheck == TimeSpan.FromSeconds(30) &&
                   o.OverlayTick == TimeSpan.FromSeconds(1) && o.RejectedProbe == TimeSpan.FromSeconds(60), "agent sozlamalari: 10 s, wait=25, 30 s, 1 s, 60 s");
        Check.True(o.BackoffMin == TimeSpan.FromSeconds(1) && o.BackoffMax == TimeSpan.FromSeconds(30) &&
                   o.HeartbeatBackoffMin == TimeSpan.FromMilliseconds(250) && o.HeartbeatBackoffMax == TimeSpan.FromMilliseconds(1500), "backoff: 1-30 s, heartbeat 250 ms - 1,5 s");
    }

    // Capability faqat o'zgarganda yuboriladi va Companion hisoboti bilan bir xil.
    private static async Task Capabilities()
    {
        await using var rig = AgentRig.Create();
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Sim.Capabilities.Count >= 1, "capability hisoboti yuboriladi");
        await Task.Delay(300);
        Check.Eq(rig.Sim.Capabilities.Count, 1, "o'zgarmagan capability qayta yuborilmaydi");
        Check.Eq(rig.Sim.Capabilities[0], Capabilities_Json(rig.Facts), "yuborilgan hisobot Capabilities.Build bilan bir xil");
        rig.Facts = new PlatformFacts(PlatformKind.Windows, "x64", HardLock: new HardLockFacts(true));
        await Checks.Eventually(() => rig.Sim.Capabilities.Count == 2, "o'zgargan capability qayta yuboriladi");
        Check.True(rig.Sim.Capabilities[1].Contains("\"enforcement\":\"hard\""), "ikkinchi hisobot kuchli bloklashni bildiradi");
        Check.True(rig.Sim.Log.Contains("PUT /api/v1/device/capabilities 204"), "capability PUT bilan yuboriladi");
    }

    private static string Capabilities_Json(PlatformFacts facts) => NetSchool.Device.Capabilities.Build(facts).ToJsonString();

    private static async Task Heartbeats()
    {
        // Overlay "online" holatdan oldin heartbeat bilan yangilanadi: eskirgan lock "online" paytida ko'rinmaydi.
        await using var rig = AgentRig.Create();
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "10"));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Has(s => s.Hub == HubState.Online), "heartbeat'dan keyin online");
        var online = rig.Ui.Statuses.First(s => s.Hub == HubState.Online);
        Check.True(online.Overlay.Locked && online.LessonId == Checks.Lesson && online.OverlayRemainingMs > 0, "birinchi online holatning o'zida overlay va dars yangilangan");
        Check.True(online.LastSeenAt is > 0, "oxirgi aloqa vaqti yoziladi");
        Check.Eq(rig.Agent.LessonId, (Guid?)Checks.Lesson, "Agent.LessonId");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        await Checks.Eventually(() => rig.Ui.Statuses.Last().Overlay is { Locked: false, LessonId: null }, "dars tugasa overlay tushadi");
        Check.Eq(rig.Ui.Statuses.Last().Enforcement, Enforcement.Soft, "enforcement berilmasa yumshoq");

        // Poll birinchi muvaffaqiyatli heartbeat'dan keyingina boshlanadi.
        await using var late = AgentRig.Create();
        var healthy = Environment.TickCount64 + 600;
        late.Sim.Heartbeat = () => Environment.TickCount64 < healthy ? new TestReply(503, []) : TestReply.Json(200, HubSim.NoLesson);
        late.Agent.Start();
        Check.True(!late.Agent.Online, "muvaffaqiyatli heartbeat'gacha Online emas");
        await Checks.Eventually(() => late.Sim.Count("GET /api/v1/device/commands") >= 1 && late.Sim.Count("POST /api/v1/device/heartbeat 200") >= 1, "poll heartbeat tiklangach boshlanadi");
        var log = late.Sim.Log;
        Check.True(log.FindIndex(l => l.StartsWith("GET /api/v1/device/commands", StringComparison.Ordinal)) > log.FindIndex(l => l == "POST /api/v1/device/heartbeat 200"),
            "birinchi muvaffaqiyatli heartbeat'dan oldin buyruq so'ralmaydi");
        Check.True(late.Has(s => s.Hub == HubState.Offline), "heartbeat xatosi: offline holat");
        Check.True(late.Agent.Online, "heartbeat o'tgach Online");

        // Buzuq 200 javob (null maydon) agentni qulatmaydi: offline, keyin to'g'ri javob bilan online.
        await using var broken = AgentRig.Create();
        broken.Sim.Heartbeat = () => TestReply.Json(200, $$$"""{"heartbeatIntervalSeconds":10,"lesson":{"id":"{{{Checks.Lesson}}}","overlay":null,"helpRequest":null}}""");
        broken.Agent.Start();
        await Checks.Eventually(() => broken.Last == HubState.Offline, "buzuq heartbeat javobi: offline");
        Check.True(!broken.Has(s => s.Hub == HubState.Online), "buzuq heartbeat javobi online qilmaydi");
        broken.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        await Checks.Eventually(() => broken.Last == HubState.Online, "to'g'ri javob kelgach online");

        // UI xatosi agentni to'xtatmaydi.
        await using var ui = AgentRig.Create();
        ui.Ui.ThrowOnPublish = true;
        ui.Agent.Start();
        await Checks.Eventually(() => ui.Sim.Count("POST /api/v1/device/heartbeat 200") >= 3, "UI Publish xatosi sikllarni to'xtatmaydi");

        // Qayta ishga tushishda saqlangan lock birinchi heartbeat'dan oldin ham ko'rinadi.
        var dir = Directory.CreateTempSubdirectory("ns-agent-restart-").FullName;
        var clock = new FakeClock();
        await using (var first = AgentRig.Create(dir: dir, clock: clock, keepDir: true)) first.Overlay.ApplyCommand("overlay.lock", "5", Checks.Lesson, "Diqqat");
        await using var second = AgentRig.Create(dir: dir, clock: clock);
        second.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson) with { DelayMs = 500 };
        second.Agent.Start();
        await Checks.Eventually(() => second.Ui.Statuses.Count > 0, "birinchi holat yetkaziladi");
        Check.True(second.Ui.Statuses[0] is { Hub: HubState.Connecting, Overlay: { Locked: true, Message: "Diqqat" } }, "qayta ishga tushgan agent saqlangan lock'ni birinchi holatda ko'rsatadi");
    }

    private static async Task Commands()
    {
        await using var rig = AgentRig.Create();
        // Heartbeat eskiroq sequence beradi: buyruq bilan qo'llangan lock uni almashtirmaydi.
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "4"));
        var lockCmd = Rig.Command("overlay.lock", "5", """{"message":"Diqqat"}""");
        var message = Rig.Command("message.show", "6", """{"text":"Salom"}""", expiresInMs: 600_000);
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Has(s => s.Hub == HubState.Online), "buyruqlar uchun online");
        // Buyruqlar ichki Rig.Now (1,8e12) ga qaratilgan: haqiqiy vaqt bilan ishlash uchun muddatni qayta yozamiz.
        var future = DateTimeOffset.UtcNow.AddMinutes(10).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
        rig.Sim.Commands.Enqueue(Retime(lockCmd, future));
        rig.Sim.Commands.Enqueue(Retime(message, future));
        await Checks.Eventually(() => rig.Has(s => s.Overlay is { Locked: true, Message: "Diqqat" }), "buyruq bilan lock ekranga chiqadi");
        await Checks.Eventually(() => rig.Sim.Statuses(Rig.IdOf(lockCmd)).SequenceEqual(["acknowledged", "succeeded"]) &&
                                      rig.Sim.Statuses(Rig.IdOf(message)).SequenceEqual(["acknowledged", "succeeded"]), "lock va xabar kvitansiyalari yuboriladi");
        Check.True(rig.Ui.Messages.SequenceEqual(["Salom"]), "xabar bir marta ko'rsatiladi");
        Check.True(rig.Ui.Statuses.Last().Overlay.Locked, "heartbeat eski sequence bilan lock'ni olib tashlamaydi");
    }

    internal static string Retime(JsonElement command, string expiresAt)
    {
        var text = command.GetRawText();
        var start = text.IndexOf("\"expiresAt\":\"", StringComparison.Ordinal);
        if (start < 0) return text;
        var valueStart = start + "\"expiresAt\":\"".Length;
        return text[..valueStart] + expiresAt + text[text.IndexOf('"', valueStart)..];
    }

    private static async Task Rejected()
    {
        // Bitta muvaffaqiyatsiz heartbeat (ikki 401) rad etish emas, offline.
        await using var single = AgentRig.Create();
        var rejects = 2;
        single.Sim.Heartbeat = () => Interlocked.Decrement(ref rejects) >= 0 ? HubSim.Unauthorized() : TestReply.Json(200, HubSim.NoLesson);
        single.Agent.Start();
        await Checks.Eventually(() => single.Has(s => s.Hub == HubState.Online), "401 dan keyin hub qaytsa online");
        Check.True(single.Has(s => s.Hub == HubState.Offline) && !single.Has(s => s.Hub == HubState.Rejected), "bitta 401: offline, rejected emas");

        await using var rig = AgentRig.Create();
        rig.Sim.Heartbeat = HubSim.Unauthorized;
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Rejected, "ketma-ket ikki 401: rejected");
        Check.True(!rig.Agent.Online, "rad etilgan qurilma Online emas");
        var polls = rig.Sim.Count("GET /api/v1/device/commands");
        await Task.Delay(700);
        Check.Eq(rig.Sim.Count("GET /api/v1/device/commands"), polls, "rejected holatda buyruq so'ralmaydi");
        Check.Eq(polls, 0, "rad etilgan qurilma hech qachon poll qilmagan");
        var probes = rig.Sim.Count("POST /api/v1/device/heartbeat");
        Check.True(probes is >= 4 and <= 12, $"rejected: heartbeat faqat vaqti-vaqti bilan tekshiriladi ({probes} so'rov)");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        await Checks.Eventually(() => rig.Last == HubState.Online, "qayta ro'yxatdan o'tgan qurilma online bo'ladi");
        await Checks.Eventually(() => rig.Sim.Count("GET /api/v1/device/commands") > 0, "online bo'lgach poll tiklanadi");
    }

    private static async Task Tls()
    {
        // Begona CA: fail-closed, holat ko'rsatiladi va urinish davom etadi (ishonch yumshatilmaydi).
        await using var rig = AgentRig.Create(pinned: TestCa.Create("Begona CA"));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.TlsError, "TLS xatosi: tls_error");
        var before = rig.Hub.Accepted;
        await Checks.Eventually(() => rig.Hub.Accepted >= before + 3, "tls_error: urinish davom etadi");
        Check.Eq(rig.Last, (HubState?)HubState.TlsError, "tls_error holati saqlanadi");
        Check.Eq(rig.Hub.Requests.Count, 0, "TLS rad etilganda hubga so'rov yetmaydi");

        // Hub qayta ishga tushayotgan paytda handshake uzilishi doimiy xato emas: keyingi urinishda hub qaytsa online.
        await using var restart = AgentRig.Create(dropFirst: 3);
        restart.Agent.Start();
        await Checks.Eventually(() => restart.Last == HubState.Online, "handshake uzilishidan keyin online");
        Check.True(!restart.Has(s => s.Hub == HubState.Rejected), "handshake uzilishi rejected emas");
        Console.WriteLine($"MA'LUMOT handshake uzilishi holatlari: {string.Join(',', restart.Ui.Statuses.Select(s => s.Hub).Distinct())}");
        Check.True(!restart.Has(s => s.Hub == HubState.TlsError), "handshake uzilishi (sertifikat rad etilmagan) tls_error emas, tarmoq xatosi");
    }

    // Hub javob bermasa overlay ijara tugagach tushadi; holat offline.
    private static async Task OfflineLease()
    {
        await using var rig = AgentRig.Create();
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "10"));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Has(s => s.Hub == HubState.Online && s.Overlay.Locked), "lock ko'rinadi");
        rig.Sim.Heartbeat = () => new TestReply(500, []);
        await Checks.Eventually(() => rig.Last == HubState.Offline, "hub javob bermasa offline");
        Check.True(rig.Ui.Statuses.Last().Overlay.Locked, "ijara tugaguncha lock ushlab turadi");
        rig.Clock.Advance(120_001);
        await Checks.Eventually(() => rig.Ui.Statuses.Last() is { Hub: HubState.Offline, Overlay.Locked: false }, "ijara tugagach offline holatda overlay tushadi");
    }

    // UI qayta chaqiruvi va daraja manbai xato bersa ham sikllar yashaydi va ijara tugaydi.
    private static async Task FailingUi()
    {
        await using var rig = AgentRig.Create(onOverlay: _ => throw new InvalidOperationException("UI yopilgan"));
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "10"));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Has(s => s.Hub == HubState.Online && s.Overlay.Locked), "xato beruvchi UI: lock ko'rinadi");
        rig.Sim.Heartbeat = () => new TestReply(500, []);
        await Checks.Eventually(() => rig.Last == HubState.Offline, "xato beruvchi UI: hub javob bermasa offline");
        rig.Clock.Advance(120_001);
        await Checks.Eventually(() => rig.Ui.Statuses.Last() is { Overlay.Locked: false }, "xato beruvchi UI: ijara tugagach overlay tushadi");
    }

    // Minglab kompyuter hubni o'zi urib qo'ymasligi kerak: rad etilgan ack, 5xx kvitansiya, wait e'tiborsiz, uzoq TLS xatosi.
    private static async Task FleetSafety()
    {
        var slow = AgentRig.Fast with { BackoffMin = TimeSpan.FromMilliseconds(100), BackoffMax = TimeSpan.FromMilliseconds(400) };
        var redelivered = Rig.Command("overlay.lock", "1").GetRawText();

        await using (var refused = AgentRig.Create(slow))
        {
            refused.Sim.ReceiptStatus = () => 409;
            refused.Sim.Redeliver.Enqueue(redelivered);
            refused.Agent.Start();
            await Checks.Eventually(() => refused.Last == HubState.Online, "rad etilgan ack: online");
            await Task.Delay(1_500);
            var gets = refused.Sim.Count("GET /api/v1/device/commands");
            Check.True(gets is >= 1 and <= 25, $"ack doim 409: poll aylanmaydi (1,5 s da {gets} ta GET)");
            Check.True(!refused.Overlay.View.Locked, "rad etilgan ack: buyruq bajarilmaydi");
        }

        await using (var failing = AgentRig.Create(slow))
        {
            failing.Sim.ReceiptStatus = () => 503;
            failing.Sim.Redeliver.Enqueue(redelivered);
            failing.Agent.Start();
            await Checks.Eventually(() => failing.Last == HubState.Online, "5xx kvitansiya: online");
            await Task.Delay(1_500);
            var gets = failing.Sim.Count("GET /api/v1/device/commands");
            Check.True(gets is >= 1 and <= 25, $"kvitansiya endpoint'i 5xx: backoff o'sadi (1,5 s da {gets} ta GET)");
        }

        await using (var instant = AgentRig.Create(slow))
        {
            instant.Sim.InstantEmpty = true;
            instant.Agent.Start();
            await Checks.Eventually(() => instant.Last == HubState.Online, "wait e'tiborsiz: online");
            await Task.Delay(1_500);
            var gets = instant.Sim.Count("GET /api/v1/device/commands");
            Check.True(gets is >= 1 and <= 25, $"hub wait'ni e'tiborsiz qoldirsa poll aylanmaydi (1,5 s da {gets} ta GET)");
        }

        // Sog'lom hub: ack qabul qilinsa kutish yo'q, kelgan buyruq darhol bajariladi (backoff ish bermaydi).
        await using (var healthy = AgentRig.Create(slow))
        {
            healthy.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "0"));
            healthy.Agent.Start();
            await Checks.Eventually(() => healthy.Last == HubState.Online, "sog'lom hub: online");
            var future = DateTimeOffset.UtcNow.AddMinutes(10).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
            var commands = Enumerable.Range(1, 3).Select(i => Retime(Rig.Command("overlay.lock", i.ToString()), future)).ToList();
            foreach (var c in commands) healthy.Sim.Commands.Enqueue(c);
            await Checks.Eventually(() => healthy.Overlay.View.Locked, "sog'lom hub: buyruqlar bajariladi");
        }

        // Uzoq TLS xatosi: dastlabki urinishlar tez, keyin sekin backoff (1-30 s) ga o'tadi.
        await using (var tls = AgentRig.Create(slow with { BackoffMin = TimeSpan.FromMilliseconds(300), BackoffMax = TimeSpan.FromMilliseconds(600), CapabilityCheck = TimeSpan.FromMilliseconds(600) }, pinned: TestCa.Create("Begona CA")))
        {
            tls.Agent.Start();
            await Checks.Eventually(() => tls.Hub.Accepted >= 4, "TLS xatosi: dastlabki urinishlar tez");
            await Task.Delay(1_500);
            Check.True(tls.Hub.Accepted <= 25, $"TLS xatosi uzoq davom etsa urinishlar sekinlashadi (1,6 s da {tls.Hub.Accepted} ta ulanish)");
            Check.Eq(tls.Last, (HubState?)HubState.TlsError, "uzoq TLS xatosi: holat tls_error");
        }

        // Sekin UI quvuri heartbeat va poll'ni to'xtatmaydi.
        await using (var pipe = AgentRig.Create())
        {
            using var release = new ManualResetEventSlim();
            pipe.Ui.PublishGate = release;
            pipe.Agent.Start();
            await Checks.Eventually(() => pipe.Sim.Count("POST /api/v1/device/heartbeat 200") >= 6, "sekin UI: heartbeat davom etadi");
            Check.Eq(pipe.Agent.LessonId, (Guid?)null, "sekin UI: holat o'qiladi");
            await Checks.Eventually(() => pipe.Sim.Count("GET /api/v1/device/commands") >= 2, "sekin UI: poll davom etadi");
            release.Set();
            await Checks.Eventually(() => pipe.Last == HubState.Online, "sekin UI: bo'shagach eng so'nggi holat yetkaziladi");
        }
    }

    private static async Task Help()
    {
        await using var rig = AgentRig.Create();
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "1"));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Online, "yordam: online");
        await rig.Agent.RaiseHelpAsync();
        await Checks.Eventually(() => rig.Ui.Statuses.Last().Help is { Id: var id } && id == Guid.Parse("00000000-0000-4000-8000-0000000000aa"), "yordam so'rovi holatda ko'rinadi");
        Check.True(rig.Sim.Log.Contains("POST /api/v1/device/help-request 200"), "yordam POST bilan yuboriladi");
        await rig.Agent.WithdrawHelpAsync();
        await Checks.Eventually(() => rig.Ui.Statuses.Last().Help is null && rig.Sim.Log.Contains("DELETE /api/v1/device/help-request 204"), "qaytarib olingan yordam so'rovi tozalanadi");

        var raised = """{"id":"00000000-0000-4000-8000-0000000000bb","raisedAt":"2026-11-02T08:00:00.000Z"}""";
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "1", help: raised));
        await Checks.Eventually(() => rig.Ui.Statuses.Last().Help is { Id: var other } && other == Guid.Parse("00000000-0000-4000-8000-0000000000bb"), "heartbeat'dagi ochiq so'rov holatga o'tadi");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "1"));
        await Checks.Eventually(() => rig.Ui.Statuses.Last().Help is null, "o'qituvchi so'rovni o'chirsa holat tozalanadi");

        rig.Agent.ReportUi(true);
        await Checks.Eventually(() => rig.Ui.Statuses.Last().UiDown, "xizmat bildirgan UiDown holatda ko'rinadi");
        rig.Agent.ReportUi(false);
        await Checks.Eventually(() => !rig.Ui.Statuses.Last().UiDown, "UI qaytsa UiDown tozalanadi");
    }

    private static async Task Shutdown()
    {
        // Javob bermaydigan hub: to'xtatish so'rovlarni kutmaydi.
        await using var silent = AgentRig.Create();
        silent.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson) with { DelayMs = 30_000 };
        silent.Agent.Start();
        await Task.Delay(300);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        await silent.Agent.StopAsync();
        Check.True(watch.ElapsedMilliseconds < 1_500, $"to'xtatish javob bermaydigan hub'ni kutmaydi ({watch.ElapsedMilliseconds} ms)");

        await using var rig = AgentRig.Create();
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Online, "to'xtatish: online");
        await rig.Agent.StopAsync();
        var seen = rig.Hub.Requests.Count;
        await Task.Delay(400);
        Check.Eq(rig.Hub.Requests.Count, seen, "to'xtatilgan agent so'rov yubormaydi");
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Hub.Requests.Count > seen, "to'xtatilgan agentni qayta ishga tushirsa bo'ladi");
    }
}
