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
        await NetworkEvent();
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

    private static void Herd()
    {
        const int agents = 300;
        var defaults = new AgentOptions();
        var rng = new Random(2026);
        var options = defaults with { Rng = rng };

        // 30 s uzilish: hub o'lgan zahoti hamma agentning poll'i bir vaqtda uziladi. Ularning birinchi qayta urinishlari tarqalgan bo'lishi kerak.
        var first = Enumerable.Range(0, agents).Select(_ => Agent.KickDelay(options).TotalMilliseconds).ToList();
        var densest = Densest(first, 100);
        Check.True(densest <= agents / 10, $"30 s uzilish: istalgan 100 ms oraliqqa ≤ 10% birinchi urinish tushadi ({densest}/{agents})");
        var naive = Enumerable.Range(0, agents).Select(_ => new Backoff(defaults.HeartbeatBackoffMin, defaults.HeartbeatBackoffMax, rng).Next().TotalMilliseconds);
        Check.True(Densest(naive, 100) > agents / 10, "nazorat: backoff'ning birinchi [0, 250 ms) tanlovi 100 ms oraliqqa 10% dan ko'p urinish tushiradi");

        // 120 s uzilish: backoff to'yingan; hub qaytganda holat moslashguncha vaqt (keyingi muvaffaqiyatli urinish).
        var recovery = new List<double>();
        var maxDelay = 0.0;
        var attempts = 0;
        foreach (var _ in Enumerable.Range(0, agents))
        {
            var retry = new HeartbeatRetry(options);
            var t = Agent.KickDelay(options).TotalMilliseconds;
            while (t < 120_000)
            {
                attempts++;
                var delay = retry.Next(HubState.Offline).TotalMilliseconds;
                maxDelay = Math.Max(maxDelay, delay);
                t += delay;
            }
            recovery.Add(t - 120_000);
        }
        recovery.Sort();
        var p95 = recovery[(int)Math.Ceiling(0.95 * agents) - 1];
        Check.True(attempts / agents >= 100 && maxDelay <= defaults.HeartbeatBackoffMax.TotalMilliseconds, $"120 s uzilish: backoff to'yingan (agentga {attempts / agents} urinish, eng uzun kutish {maxDelay:F0} ms)");
        Check.True(p95 <= 2_000, $"120 s uzilishdan keyin holat moslashguncha p95 ≤ 2 s ({p95:F0} ms)");

        // Haqiqiy TLS xatosi (noto'g'ri CA) esa hubni urmaydi: 3 tezdan keyin sekin backoff (1-30 s).
        var tlsMax = 0.0;
        foreach (var _ in Enumerable.Range(0, agents))
        {
            var retry = new HeartbeatRetry(options);
            for (var i = 0; i < 12; i++) tlsMax = Math.Max(tlsMax, retry.Next(HubState.TlsError).TotalMilliseconds);
        }
        Check.True(tlsMax > 10_000, $"uzoq TLS xatosi: kutish 30 s gacha cho'ziladi ({tlsMax:F0} ms)");
        var mixed = new HeartbeatRetry(options);
        for (var i = 0; i < 8; i++) mixed.Next(HubState.TlsError);
        Check.True(Enumerable.Range(0, 50).All(_ => mixed.Next(HubState.Offline).TotalMilliseconds <= defaults.HeartbeatBackoffMax.TotalMilliseconds), "TLS xatosidan keyin hub o'chdi (offline): tez backoff'ga qaytadi");
    }

    private static async Task NetworkEvent()
    {
        // Backoff to'yingan, tarmoq qaytdi: birinchi urinish < 250 ms (kutilayotgan urinish yarim soniyadan keyin edi).
        var net = new FakeNetwork();
        await using var rig = AgentRig.Create(Shipped(new FixedRandom(0.4)), network: net);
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
        Check.True(firstHeartbeat < 250, $"tarmoq hodisasidan keyingi birinchi urinish < 250 ms ({firstHeartbeat} ms)");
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
            await again.Agent.StopAsync();
            Check.Eq(again.Sim.Statuses(pending).Count, 1, "kvitansiya bir marta ketdi");
        }
        await using (var third = AgentRig.Create(dir: pendingDir))
        {
            third.Agent.Start();
            await Checks.Eventually(() => third.Last == HubState.Online, "uchinchi ishga tushish: online");
            await Task.Delay(700);
            Check.Eq(third.Sim.Statuses(pending).Count, 0, "yuborilgan kvitansiya yana yuborilmadi");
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
}
