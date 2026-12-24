using System.Text.Json;
using NetSchool.Device;

internal sealed class FakeNetwork : INetworkSignal
{
    public event Action? Changed;
    public void Raise() => Changed?.Invoke();
}

// D05 (Task 10): uzilishdan keyin holatni tiklash. Jitter siyosati haqiqiy `Backoff`, `HeartbeatRetry` va `AgentOptions` bilan
// virtual vaqtda (300 agent), ulanish tartibi va tarmoq hodisasi esa haqiqiy `Agent` bilan real vaqtda sinaladi.
internal static class ReconnectChecks
{
    public static async Task RunAsync()
    {
        Herd();
        KickSpread();
        await FleetRecovery();
        await NetworkEvent();
        await EventCoalescing();
        await OfflineEvents();
        await KickDuringBackoff();
        await NetworkWakesPoll();
        await PollBackoffReset();
        await Ordering();
        await StaleAfterOutage();
        await Restart();
        await OverlayAcrossRestart();
    }

    // Yuborilgan backoff doimiylari bilan (AgentOptions defaultlari), faqat Rng almashtiriladi.
    private static AgentOptions Shipped(Random rng)
    {
        var d = new AgentOptions();
        return AgentRig.Fast with
        {
            HeartbeatBackoffMin = d.HeartbeatBackoffMin,
            HeartbeatBackoffMax = d.HeartbeatBackoffMax,
            BackoffMin = d.BackoffMin,
            BackoffMax = d.BackoffMax,
            Rng = rng,
        };
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static long StopwatchMs() => System.Diagnostics.Stopwatch.GetTimestamp() * 1000 / System.Diagnostics.Stopwatch.Frequency;
    private static string Future() => DateTimeOffset.UtcNow.AddMinutes(10).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");

    // Istalgan `windowMs` oraliqqa tushgan eng ko'p urinish (surilma oyna).
    private static int Densest(IEnumerable<double> times, double windowMs)
    {
        var sorted = times.Order().ToList();
        var best = 0;
        for (int lo = 0, hi = 0; hi < sorted.Count; hi++)
        {
            while (sorted[hi] - sorted[lo] >= windowMs) lo++;
            best = Math.Max(best, hi - lo + 1);
        }
        return best;
    }

    // Xotira soati bilan: `HeartbeatRetry` vaqtni tashqaridan oladi.
    private static void Herd()
    {
        const int agents = 300;
        var defaults = new AgentOptions();
        var rng = new Random(2026);
        var options = defaults with { Rng = rng };

        // Tarmoq hodisasidan keyin (Reset) birinchi urinish < 250 ms: har safar, tasodifdan qat'i nazar.
        var clock = 0L;
        var retry = new HeartbeatRetry(options, () => clock);
        var firsts = Enumerable.Range(0, 1_000).Select(_ =>
        {
            retry.Reset();
            return retry.Next(HubState.Offline).TotalMilliseconds;
        }).ToList();
        Check.True(firsts.Max() < 250, "Reset'dan keyingi birinchi kutish har doim < 250 ms");
        Check.True(firsts.Max() - firsts.Min() > 200, $"Reset'dan keyingi birinchi urinishlar qurilmalar bo'ylab yoyilgan ({firsts.Min():F0}-{firsts.Max():F0} ms)");

        // Uzluksiz tarmoq xatosi: 3 daqiqagacha <= 1,5 s, keyin <= 5 s, 30 daqiqadan keyin <= 10 s; muvaffaqiyat qaytaradi.
        retry.Reset();
        double Longest(int draws)
        {
            var longest = 0.0;
            for (var i = 0; i < draws; i++) longest = Math.Max(longest, retry.Next(HubState.Offline).TotalMilliseconds);
            return longest;
        }
        clock = 0;
        var early = Longest(200);
        clock = 179_000;
        early = Math.Max(early, Longest(200));
        Check.True(early <= 1_500 && early > 1_000, $"dastlabki 3 daqiqada kutish <= 1,5 s ({early:F0} ms)");
        clock = 181_000;
        var degraded = Longest(400);
        Check.True(degraded is > 1_500 and <= 5_000, $"3 daqiqadan keyin chegara 5 s ({degraded:F0} ms)");
        clock = 31 * 60_000;
        var deep = Longest(600);
        Check.True(deep is > 5_000 and <= 10_000, $"30 daqiqadan keyin chegara 10 s ({deep:F0} ms)");
        retry.Reset();
        Check.True(Longest(50) <= 1_500, "muvaffaqiyat/tarmoq hodisasi (Reset) tez backoff'ga qaytaradi");

        // Haqiqiy TLS xatosi (noto'g'ri CA) hubni urmaydi: 3 tezdan keyin sekin backoff (1-30 s); hub o'chdi (offline) tez backoff'ga qaytaradi.
        var tlsMax = 0.0;
        foreach (var _ in Enumerable.Range(0, agents))
        {
            var tls = new HeartbeatRetry(options, () => clock);
            for (var i = 0; i < 12; i++) tlsMax = Math.Max(tlsMax, tls.Next(HubState.TlsError).TotalMilliseconds);
        }
        Check.True(tlsMax > 10_000, $"uzoq TLS xatosi: kutish 30 s gacha cho'ziladi ({tlsMax:F0} ms)");
        var mixed = new HeartbeatRetry(options, () => clock);
        for (var i = 0; i < 8; i++) mixed.Next(HubState.TlsError);
        Check.True(Enumerable.Range(0, 50).All(_ => mixed.Next(HubState.Offline).TotalMilliseconds <= defaults.HeartbeatBackoffMax.TotalMilliseconds), "TLS xatosidan keyin hub o'chdi (offline): tez backoff'ga qaytadi");

        // Rad etilgan qurilmalar bir vaqtda tekshirilmasin: [0,5x, 1,5x).
        var probes = Enumerable.Range(0, 300).Select(_ => new HeartbeatRetry(options, () => clock).Next(HubState.Rejected).TotalSeconds).ToList();
        Check.True(probes.All(p => p is >= 30 and < 90) && probes.Distinct().Count() > 250, "rad etilgan qurilma tekshiruvi jitterli (30-90 s)");
    }

    // 300 agent: hub o'lgan zahoti hamma poll'i bir vaqtda uziladi. Heartbeat tekshiruvi `KickDelay` bo'ylab yoyiladi. "Istalgan 100 ms oraliqqa
    // <= 10% urinish" ehtimoliy mezon: qat'iy urug'da to'liq bajariladi, 2000 urug'ning kamida 97% ida (2 s da o'lchangan 97,75%). Yuqoridan esa xona 2 s ichida tiklanishi cheklaydi:
    // kick kutishining p95 i 2 s dan kichik. Backoff doimiylari (`HeartbeatBackoffMax`) o'zgarsa ham bu mezon o'zgarmaydi.
    private static void KickSpread()
    {
        const int agents = 300, seeds = 2_000;
        var defaults = new AgentOptions();
        int DensestKick(AgentOptions o, int seed)
        {
            var rng = new Random(seed);
            return Densest(Enumerable.Range(0, agents).Select(_ => Agent.KickDelay(o with { Rng = rng }).TotalMilliseconds), 100);
        }
        double Share(AgentOptions o) => 100.0 * Enumerable.Range(0, seeds).Count(seed => DensestKick(o, seed) <= agents / 10) / seeds;
        var share = Share(defaults);
        var worst = Enumerable.Range(0, seeds).Max(seed => DensestKick(defaults, seed));
        Check.True(share >= 97, $"KickDelay: istalgan 100 ms oraliqqa <= 10% mezoni {seeds} urug'ning {share:F2}% ida bajarildi (>= 97%), eng yomon urug' {worst}/{agents}");
        var fixedSeed = DensestKick(defaults, 2026);
        Check.True(fixedSeed <= agents / 10, $"KickDelay: qat'iy urug'da (2026) istalgan 100 ms oraliqqa <= 10% ({fixedSeed}/{agents})");
        var rngP95 = new Random(2026);
        var delays = Enumerable.Range(0, 10_000).Select(_ => Agent.KickDelay(defaults with { Rng = rngP95 }).TotalMilliseconds).Order().ToList();
        var p95 = delays[(int)Math.Ceiling(0.95 * delays.Count) - 1];
        Check.True(p95 < 2_000, $"KickDelay p95 < 2 s ({p95:F0} ms)");
        Check.True(Share(defaults with { HeartbeatBackoffMax = TimeSpan.FromMilliseconds(600) }) >= 97, "KickDelay heartbeat backoff chegarasiga bog'liq emas");
        var narrow = Share(defaults with { PollFailureSpread = TimeSpan.FromMilliseconds(1_500) });
        Check.True(narrow < 97, $"nazorat: spread 1,5 s bo'lsa mezon urug'larning atigi {narrow:F2}% ida bajariladi (< 97%)");
        var rngNaive = new Random(1);
        var naive = Enumerable.Range(0, agents).Select(_ => new Backoff(defaults.HeartbeatBackoffMin, defaults.HeartbeatBackoffMax, rngNaive).Next().TotalMilliseconds);
        Check.True(Densest(naive, 100) > agents / 10, "nazorat: backoff'ning birinchi [0, 250 ms) tanlovi 100 ms oraliqqa 10% dan ko'p urinish tushiradi");
    }

    // Agent darajasida o'lchov: 30 ta haqiqiy Agent (xona), yuborilgan backoff doimiylari, bitta TestHub. Hub 3,5 s yopiladi, so'ng qaytganda
    // har agent holati online bo'lguncha vaqt (p95 <= 2 s).
    private static async Task FleetRecovery()
    {
        const int size = 30;
        var d = new AgentOptions();
        var ca = TestCa.Create("Fleet CA");
        var sim = new HubSim();
        await using var hub = new TestHub(ca.Issue("localhost"), sim.Reply);
        var dir = Directory.CreateTempSubdirectory("ns-fleet-").FullName;
        var agents = new List<(Agent Agent, HubClient Client, StampUi Ui)>();
        for (var i = 0; i < size; i++)
        {
            var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, NowMs));
            var ui = new StampUi();
            var overlay = new OverlayLease(new FakeClock(), Path.Combine(dir, $"overlay{i}.json"), _ => { });
            var processor = new CommandProcessor(client, new OutcomeStore(Path.Combine(dir, $"outcomes{i}.json")), overlay, ui, null, NowMs, TimeSpan.FromMilliseconds(5));
            var options = AgentRig.Fast with
            {
                Heartbeat = TimeSpan.FromSeconds(1),
                HeartbeatBackoffMin = d.HeartbeatBackoffMin,
                HeartbeatBackoffMax = d.HeartbeatBackoffMax,
                BackoffMin = d.BackoffMin,
                BackoffMax = d.BackoffMax,
                Rng = new Random(100 + i),
            };
            agents.Add((new Agent(new AgentDeps(client, processor, overlay, ui, _ => Task.FromResult(new PlatformFacts(PlatformKind.Windows, "x64"))), options), client, ui));
        }
        try
        {
            foreach (var a in agents) a.Agent.Start();
            await Checks.Eventually(() => agents.All(a => a.Ui.OnlineTimes().Count > 0), "xona: hamma agent online", 20_000);
            hub.Down = true;
            await Task.Delay(3_500);
            hub.Down = false;
            var up = StopwatchMs();
            await Checks.Eventually(() => agents.All(a => a.Ui.OnlineTimes().Any(t => t >= up)), "xona: hub qaytgach hamma agent online", 20_000);
            var recovery = agents.Select(a => a.Ui.OnlineTimes().First(t => t >= up) - up).Order().ToList();
            var p95 = recovery[(int)Math.Ceiling(0.95 * size) - 1];
            Check.True(p95 <= 2_000, $"30 agentli xona: hub 3,5 s yopilib qaytgach holat moslashguncha p95 <= 2 s ({p95} ms, max {recovery[^1]} ms)");
        }
        finally
        {
            foreach (var a in agents)
            {
                await a.Agent.StopAsync();
                a.Client.Dispose();
            }
            try { Directory.Delete(dir, true); } catch (IOException) { }
        }
    }

    private sealed class StampUi : IStudentUi
    {
        private readonly Lock _gate = new();
        private readonly List<long> _online = [];
        public List<long> OnlineTimes() { lock (_gate) return [.. _online]; }
        public Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct) => Task.FromResult(true);
        public void Notice(StudentNotice notice) { }

        public void Publish(AgentStatus status)
        {
            if (status.Hub == HubState.Online) lock (_gate) _online.Add(StopwatchMs());
        }
    }

    private static async Task NetworkEvent()
    {
        // Backoff to'yingan, tarmoq qaytdi: birinchi urinish < 250 ms (kutilayotgan urinish yarim soniyadan keyin edi).
        var net = new FakeNetwork();
        // Chegara 8 s: 3,2 s uzilishdan keyin hodisasiz keyingi urinish yana ~3 s keyin bo'lardi.
        await using var rig = AgentRig.Create(Shipped(new FixedRandom(0.4)) with { HeartbeatBackoffMax = TimeSpan.FromSeconds(8) }, network: net);
        rig.Hub.Down = true;
        rig.Agent.Start();
        await Task.Delay(3_200);
        Check.True(rig.Sim.Log.Count == 0 && rig.Last != HubState.Online, "hub yopiq: heartbeat urinishlari backoff bilan davom etadi");
        rig.Hub.Down = false;
        var raised = StopwatchMs();
        net.Raise();
        await Checks.Eventually(() => rig.Sim.Log.Contains("POST /api/v1/device/heartbeat 200"), "tarmoq hodisasidan keyin heartbeat o'tdi", 3_000);
        var log = rig.Sim.Log;
        var firstHeartbeat = rig.Sim.Times[log.IndexOf("POST /api/v1/device/heartbeat 200")] - raised;
        // Nisbiy: hodisasiz keyingi urinish ~3 s keyin edi; yuklangan mashinada qat'iy 250 ms emas.
        Check.True(firstHeartbeat < 1_500, $"tarmoq hodisasidan keyingi birinchi urinish kutilayotgan backoff'dan oldin ({firstHeartbeat} ms)");
        await Checks.Eventually(() => rig.Last == HubState.Online, "tarmoq hodisasidan keyin online");

        // Hub javobi hech qachon kelmaydi (kabel uzilgan): osilgan so'rov 10 s timeout'ni kutmay uziladi.
        var hungNet = new FakeNetwork();
        await using var hung = AgentRig.Create(Shipped(new FixedRandom(0.4)), network: hungNet);
        hung.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson) with { DelayMs = 30_000 };
        hung.Agent.Start();
        await Task.Delay(500);
        hung.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        hungNet.Raise();
        await Checks.Eventually(() => hung.Last == HubState.Online, "osilgan heartbeat tarmoq hodisasida uzilib, qayta urinish online qildi", 2_000);

        // To'xtatilgan agent hodisaga javob bermaydi (obuna olib tashlanadi).
        var stopNet = new FakeNetwork();
        await using var stopped = AgentRig.Create(Shipped(new FixedRandom(0.4)), network: stopNet);
        stopped.Agent.Start();
        await Checks.Eventually(() => stopped.Last == HubState.Online, "to'xtatish uchun online");
        await stopped.Agent.StopAsync();
        var seen = stopped.Hub.Requests.Count;
        stopNet.Raise();
        await Task.Delay(300);
        Check.Eq(stopped.Hub.Requests.Count, seen, "to'xtatilgan agent tarmoq hodisasida so'rov yubormaydi");
    }

    private static async Task Ordering()
    {
        // Uzilishdan keyingi birinchi muvaffaqiyatli javobdan so'ng: heartbeat -> kvitansiya -> poll.
        await using var outage = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) });
        outage.Outcomes.Record(Guid.NewGuid(), Outcome.Succeeded, NowMs());
        outage.Hub.Down = true;
        outage.Agent.Start();
        await Task.Delay(600);
        Check.True(outage.Sim.Log.Count == 0, "uzilish: hubga hech narsa yetmadi");
        outage.Hub.Down = false;
        await Checks.Eventually(() => outage.Sim.Log.Any(l => l.StartsWith("GET /api/v1/device/commands", StringComparison.Ordinal)), "tiklangach poll boshlandi");
        var log = outage.Sim.Log;
        var heartbeat = log.IndexOf("POST /api/v1/device/heartbeat 200");
        var receipt = log.FindIndex(l => l.Contains("/receipt", StringComparison.Ordinal));
        var poll = log.FindIndex(l => l.StartsWith("GET /api/v1/device/commands", StringComparison.Ordinal));
        Check.True(heartbeat >= 0 && heartbeat < receipt && receipt < poll, $"tiklangach tartib: heartbeat, kvitansiya, poll ({heartbeat}, {receipt}, {poll})");

        // Poll yiqilsa (hub qayta ishga tushdi), heartbeat sekin uxlab turgan bo'lsa ham undan keyingi poll heartbeat'dan keyin bo'ladi.
        await using var blip = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) });
        var polls = 0;
        var pending = Guid.NewGuid();
        blip.Sim.PollFault = () =>
        {
            if (Interlocked.Increment(ref polls) != 2) return null;
            blip.Outcomes.Record(pending, Outcome.Succeeded, NowMs());
            return new TestReply(500, []);
        };
        blip.Agent.Start();
        await Checks.Eventually(() => blip.Sim.Log.Count(l => l.StartsWith("GET /api/v1/device/commands 200", StringComparison.Ordinal)) >= 2, "poll yiqilgandan keyin yana poll", 10_000);
        var after = blip.Sim.Log.SkipWhile(l => l != "GET /api/v1/device/commands 500").Skip(1).Where(l => !l.StartsWith("PUT", StringComparison.Ordinal)).Take(3).ToList();
        Check.True(after.Count == 3 && after[0] == "POST /api/v1/device/heartbeat 200" && after[1].Contains("/receipt", StringComparison.Ordinal) && after[2] == "GET /api/v1/device/commands 200",
            $"poll yiqilgach: heartbeat, kvitansiya, poll ({string.Join(" | ", after)})");

        // Yiqilgan poll'dan keyin hub javob bermasa poll aylanmaydi: heartbeat o'tmaguncha poll yo'q.
        await using var dead = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) });
        dead.Agent.Start();
        await Checks.Eventually(() => dead.Sim.Count("GET /api/v1/device/commands") >= 1, "o'lik hub: birinchi poll");
        dead.Sim.Heartbeat = () => new TestReply(503, []);
        dead.Sim.PollFault = () => new TestReply(500, []);
        await Task.Delay(1_500);
        var heartbeats = dead.Sim.Count("POST /api/v1/device/heartbeat");
        var pollsDuring = dead.Sim.Count("GET /api/v1/device/commands");
        Check.True(heartbeats >= 1 && pollsDuring <= 3, $"heartbeat o'tmaganda poll aylanmaydi (heartbeat {heartbeats}, poll {pollsDuring})");
    }

    private static async Task StaleAfterOutage()
    {
        // Uzilish paytida lock, keyin unlock berildi; hub qaytgach birinchi heartbeat ochiq holatni beradi, eskirgan lock ekranga chiqmaydi.
        await using var rig = AgentRig.Create();
        rig.Hub.Down = true;
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "6"));
        var past = DateTimeOffset.UtcNow.AddSeconds(-30).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
        var locked = Rig.Command("overlay.lock", "5");
        var unlocked = Rig.Command("overlay.unlock", "6");
        var expired = Rig.Command("message.show", "7", """{"text":"Eskirgan"}""");
        rig.Sim.Commands.Enqueue(AgentChecks.Retime(locked, Future()));
        rig.Sim.Commands.Enqueue(AgentChecks.Retime(unlocked, Future()));
        rig.Sim.Commands.Enqueue(AgentChecks.Retime(expired, past));
        rig.Agent.Start();
        await Task.Delay(300);
        rig.Hub.Down = false;
        await Checks.Eventually(() => rig.Sim.Statuses(Rig.IdOf(expired)).SequenceEqual(["acknowledged", "failed:error"]), "muddati o'tgan xabar failed/error oldi");
        Check.True(rig.Sim.Statuses(Rig.IdOf(locked)).SequenceEqual(["acknowledged", "succeeded"]) && rig.Sim.Statuses(Rig.IdOf(unlocked)).SequenceEqual(["acknowledged", "succeeded"]),
            "eskirgan lock va unlock succeeded oldi");
        Check.True(!rig.Has(s => s.Overlay.Locked), "uzilish paytidagi lock keyin unlock: lock ekranga chiqmadi");
        Check.Eq(rig.Ui.Messages.Count, 0, "muddati o'tgan xabar ko'rsatilmadi");
    }

    private static async Task Restart()
    {
        // 24 soat ichida qayta ishga tushgandan keyin takroriy commandId: xabar qayta ko'rsatilmaydi, faqat kvitansiya qayta yuboriladi.
        var dir = Directory.CreateTempSubdirectory("ns-reconnect-").FullName;
        var message = JsonDocument.Parse(AgentChecks.Retime(Rig.Command("message.show", "1", """{"text":"Salom"}"""), Future())).RootElement.Clone();
        var id = Rig.IdOf(message);
        await using (var first = AgentRig.Create(dir: dir, keepDir: true))
        {
            first.Sim.Commands.Enqueue(message.GetRawText());
            first.Agent.Start();
            await Checks.Eventually(() => first.Sim.Statuses(id).SequenceEqual(["acknowledged", "succeeded"]), "birinchi ishga tushish: xabar ko'rsatildi va kvitansiya ketdi");
            Check.Eq(first.Ui.Messages.Count, 1, "xabar bir marta ko'rsatildi");
        }
        await using (var second = AgentRig.Create(dir: dir, keepDir: true))
        {
            second.Sim.Redeliver.Enqueue(message.GetRawText());
            second.Agent.Start();
            await Checks.Eventually(() => second.Sim.Statuses(id).Count >= 1, "qayta ishga tushgandan keyin kvitansiya qayta yuborildi");
            await Task.Delay(300);
            Check.True(second.Ui.Messages.Count == 0 && second.Sim.Statuses(id).All(s => s == "succeeded"), "qayta yetkazilgan xabar qayta ko'rsatilmadi, ack ham yuborilmadi");
        }

        // Kvitansiya yuborilayotganda jarayon o'ldi: natija diskda, qayta ishga tushganda bir marta ketadi, keyin hech qachon.
        var pendingDir = Directory.CreateTempSubdirectory("ns-reconnect-").FullName;
        var pending = Guid.NewGuid();
        await using (var crashed = AgentRig.Create(dir: pendingDir, keepDir: true)) crashed.Outcomes.Record(pending, Outcome.Succeeded, NowMs());
        await using (var again = AgentRig.Create(dir: pendingDir, keepDir: true))
        {
            again.Agent.Start();
            await Checks.Eventually(() => again.Sim.Statuses(pending).Count == 1, "yozilgan natija qayta ishga tushganda yuborildi");
            // Hub qabul qilgani yetmaydi: belgi diskka undan keyin yoziladi, oldinroq to'xtatilsa kvitansiya qayta ketadi (at-least-once).
            await Checks.Eventually(() => !again.Outcomes.Pending().Any(), "yuborilgan kvitansiya diskda belgilandi");
            await again.Agent.StopAsync();
            Check.Eq(again.Sim.Statuses(pending).Count, 1, "kvitansiya hubga yetdi (at-least-once, hub idempotent): bitta");
        }
        await using (var third = AgentRig.Create(dir: pendingDir))
        {
            third.Agent.Start();
            await Checks.Eventually(() => third.Last == HubState.Online, "uchinchi ishga tushish: online");
            await Task.Delay(700);
            Check.Eq(third.Sim.Statuses(pending).Count, 0, "yuborilgan (settled) kvitansiya keyingi ishga tushishda qayta yuborilmaydi");
        }
    }

    private static async Task OverlayAcrossRestart()
    {
        // Hub o'chiq paytida qayta ishga tushish: lock o'sha boot'da va ijara tugamagan bo'lsa tiklanadi; reboot'dan keyin tiklanmaydi.
        var dir = Directory.CreateTempSubdirectory("ns-reconnect-").FullName;
        var clock = new FakeClock();
        await using (var first = AgentRig.Create(dir: dir, clock: clock, keepDir: true))
        {
            first.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "10"));
            first.Agent.Start();
            await Checks.Eventually(() => first.Has(s => s.Hub == HubState.Online && s.Overlay.Locked), "lock heartbeat bilan keldi");
        }
        var rebootDir = Directory.CreateTempSubdirectory("ns-reconnect-").FullName;
        File.Copy(Path.Combine(dir, "overlay.json"), Path.Combine(rebootDir, "overlay.json"));
        clock.Advance(30_000);
        await using (var second = AgentRig.Create(dir: dir, clock: clock))
        {
            second.Hub.Down = true;
            second.Agent.Start();
            await Checks.Eventually(() => second.Ui.Statuses.Count > 0, "hub o'chiq: birinchi holat");
            Check.True(second.Ui.Statuses[0] is { Overlay.Locked: true, OverlayRemainingMs: > 80_000 and <= 90_000 }, "hub o'chiq: saqlangan lock ijara qoldig'i bilan tiklandi");
            clock.Advance(91_000);
            await Checks.Eventually(() => second.Ui.Statuses.Last() is { Overlay.Locked: false }, "hub o'chiq: ijara tugagach lock tushdi");
        }
        await using var rebooted = AgentRig.Create(dir: rebootDir, clock: new FakeClock { UptimeMs = 1_000, WallMs = clock.WallMs });
        rebooted.Hub.Down = true;
        rebooted.Agent.Start();
        await Checks.Eventually(() => rebooted.Ui.Statuses.Count > 0, "reboot: birinchi holat");
        Check.True(!rebooted.Has(s => s.Overlay.Locked), "reboot'dan keyin lock tiklanmaydi");
    }

    // Tarmoq hodisalari birlashtiriladi: sekundiga 10 hodisa (VPN/Hyper-V/Wi-Fi) ortiqcha heartbeat bermaydi.
    private static async Task EventCoalescing()
    {
        var net = new FakeNetwork();
        var clock = new FakeClock();
        await using var rig = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) }, clock: clock, network: net);
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Online, "birlashtirish: online");
        int Beats() => rig.Sim.Count("POST /api/v1/device/heartbeat");
        var before = Beats();
        for (var i = 0; i < 10; i++)
        {
            clock.Advance(100);
            net.Raise();
        }
        await Task.Delay(400);
        Check.Eq(Beats(), before, "heartbeat'dan keyin 1 s ichidagi 10 hodisa ortiqcha heartbeat bermadi");
        clock.Advance(3_000);
        net.Raise();
        await Checks.Eventually(() => Beats() == before + 1, "oyna o'tgach birinchi hodisa bitta heartbeat berdi");
        for (var i = 0; i < 10; i++)
        {
            clock.Advance(100);
            net.Raise();
        }
        await Task.Delay(400);
        Check.Eq(Beats(), before + 1, "oyna ichidagi qolgan hodisalar e'tiborsiz (10 hodisa/s, jami bitta heartbeat)");
        clock.Advance(5_000);
        net.Raise();
        await Checks.Eventually(() => Beats() == before + 2, "keyingi oynada yana bitta heartbeat");
    }

    // Offline: oyna ichidagi hodisa yutilmaydi, oyna oxirida bitta urinish beradi; 10 hodisa/s bitta darhol va bitta kechiktirilgan urinishdan
    // ko'p bermaydi.
    private static async Task OfflineEvents()
    {
        var net = new FakeNetwork();
        var clock = new FakeClock();
        await using var rig = AgentRig.Create(AgentRig.Fast with { Heartbeat = TimeSpan.FromSeconds(30) }, clock: clock, network: net);
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson) with { DelayMs = 30_000 };
        rig.Agent.Start();
        await Task.Delay(300);
        net.Raise(); // link ko'tarildi: urinish yana osilib qoladi
        await Task.Delay(300);
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        clock.Advance(500);
        net.Raise(); // manzil keldi (oyna ichida)
        await Checks.Eventually(() => rig.Last == HubState.Online, "offline: oyna ichidagi hodisa yutilmadi (kechiktirilgan urinish online qildi)", 3_000);

        var stream = new PokeStream();
        var downNet = new FakeNetwork();
        var downClock = new FakeClock();
        await using var down = AgentRig.Create(AgentRig.Fast, clock: downClock, network: downNet, thumbnails: stream);
        down.Sim.Heartbeat = () => new TestReply(503, []);
        down.Agent.Start();
        await Checks.Eventually(() => down.Last == HubState.Offline, "10 hodisa/s: offline");
        for (var i = 0; i < 10; i++)
        {
            downClock.Advance(100);
            downNet.Raise();
        }
        Check.Eq(stream.Pokes, 1, "offline: 10 hodisa darhol bitta urinish berdi");
        await Task.Delay(2_300); // kechiktirilgan urinish haqiqiy vaqtda oyna qoldig'ini kutadi
        Check.Eq(stream.Pokes, 2, "offline: oyna oxirida yana bitta urinish");
    }

    // Poll yiqilishi heartbeat backoff kutayotganda kelsa, kutish `KickDelay` gacha uzaymaydi (ikkisining kichigi).
    private static async Task KickDuringBackoff()
    {
        var options = AgentRig.Fast with
        {
            Heartbeat = TimeSpan.FromMilliseconds(100),
            HeartbeatBackoffMin = TimeSpan.FromSeconds(2),
            HeartbeatBackoffMax = TimeSpan.FromSeconds(2),
            PollFailureSpread = TimeSpan.FromSeconds(30),
            Rng = new FixedRandom(0.99),
        };
        await using var rig = AgentRig.Create(options);
        var polls = 0;
        rig.Sim.PollFault = () => Interlocked.Increment(ref polls) == 1 ? new TestReply(500, []) { DelayMs = 1_000 } : null;
        rig.Agent.Start();
        await Checks.Eventually(() => polls == 1, "kick: poll yo'lda");
        rig.Sim.Heartbeat = () => new TestReply(503, []);
        await Task.Delay(1_300); // heartbeat 2 s backoff'da, poll 500 keldi
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        var before = rig.Sim.Count("POST /api/v1/device/heartbeat 200");
        await Checks.Eventually(() => rig.Sim.Count("POST /api/v1/device/heartbeat 200") > before, "poll yiqilishi heartbeat backoff kutishini uzaytirmadi", 3_000);
    }

    // Online holatda tarmoq hodisasi (heartbeat eskirgan) uxlayotgan poll'ni uyg'otadi va backoff'ni qaytadan boshlaydi.
    private static async Task NetworkWakesPoll()
    {
        var net = new FakeNetwork();
        var clock = new FakeClock();
        var options = AgentRig.Fast with
        {
            Heartbeat = TimeSpan.FromSeconds(30),
            PollFailureSpread = TimeSpan.FromMilliseconds(10),
            BackoffMin = TimeSpan.FromMilliseconds(500),
            BackoffMax = TimeSpan.FromSeconds(30),
            Rng = new FixedRandom(0.99),
        };
        await using var rig = AgentRig.Create(options, clock: clock, network: net);
        rig.Sim.PollFault = () => new TestReply(500, []);
        int Polls() => rig.Sim.Count("GET /api/v1/device/commands");
        rig.Agent.Start();
        // 0,5 + 1 + 2 s: to'rtinchi xatodan keyin poll ~4 s uxlaydi.
        await Checks.Eventually(() => Polls() == 4, "backoff o'sdi: to'rtta yiqilgan poll", 8_000);
        await Task.Delay(200);
        clock.Advance(3_000);
        net.Raise();
        await Checks.Eventually(() => Polls() == 5, "tarmoq hodisasi uxlayotgan poll'ni uyg'otdi", 1_000);
        await Checks.Eventually(() => Polls() == 6, "tarmoq hodisasi poll backoff'ini qaytadan boshladi", 2_000);
    }

    // Hub tiklanishi poll backoff'ini qaytadan boshlaydi: poll 30 s gacha uxlab qolmaydi. Yuklovchi va miniatura soketi ham uyg'otiladi.
    private static async Task PollBackoffReset()
    {
        var net = new FakeNetwork();
        var stream = new PokeStream();
        var options = AgentRig.Fast with { BackoffMin = TimeSpan.FromSeconds(30), BackoffMax = TimeSpan.FromSeconds(30), Rng = new FixedRandom(0.99) };
        await using var rig = AgentRig.Create(options, network: net, thumbnails: stream);
        var down = false;
        var polls = 0;
        rig.Sim.Heartbeat = () => down ? new TestReply(503, []) : TestReply.Json(200, HubSim.NoLesson);
        // Poll yiqildi (30 s backoff'ga tushdi) va shu paytda hub heartbeat'i ham yiqiladi: tiklangach poll 30 s kutmasligi kerak.
        rig.Sim.PollFault = () =>
        {
            if (Interlocked.Increment(ref polls) != 2) return null;
            down = true;
            return new TestReply(500, []);
        };
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Last == HubState.Offline, "poll yiqildi, heartbeat ham: offline");
        await Task.Delay(300);
        var before = rig.Sim.Count("GET /api/v1/device/commands");
        down = false;
        await Checks.Eventually(() => rig.Sim.Count("GET /api/v1/device/commands") > before, "hub tiklangach poll 30 s backoff'ni kutmay davom etdi", 3_000);
        Check.True(stream.Pokes >= 1, "hub tiklanishi miniatura soketini uyg'otdi");
        var pokes = stream.Pokes;
        rig.Hub.Down = true;
        await Checks.Eventually(() => rig.Last == HubState.Offline, "hub yana yopiq");
        net.Raise();
        Check.True(stream.Pokes > pokes, "tarmoq hodisasi miniatura soketini uyg'otdi");
    }

    private sealed class PokeStream : IThumbnailStream
    {
        private int _pokes;
        public int Pokes => Volatile.Read(ref _pokes);
        public void Start(ThumbnailDirective directive) { }
        public void Stop() { }
        public void Poke() => Interlocked.Increment(ref _pokes);
    }
}
