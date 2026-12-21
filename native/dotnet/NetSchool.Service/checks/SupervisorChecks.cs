using System.Runtime.Versioning;
using NetSchool.Device;
using NetSchool.Service;

internal sealed class FakeChild(int id, long lifetimeMs = -1) : IChildProcess
{
    public int Id { get; } = id;
    // -1: o'zi tugamaydi (Kill'gacha).
    public long LifetimeMs { get; } = lifetimeMs;
    public bool HasExited { get; set; }
    public int ExitCode { get; set; } = 1;
    public int Kills { get; private set; }
    public bool Disposed { get; private set; }
    public Exception? KillError { get; init; }

    public void Kill()
    {
        Kills++;
        if (KillError != null) throw KillError;
        HasExited = true;
    }

    public void Dispose() => Disposed = true;
}

// Go `supervise/supervisor_test.go` vektorlari Step() modelida: jarayon `LifetimeMs` yashaydi, so'ng supervisor kutadi.
internal static class SupervisorChecks
{
    private static readonly Session S1 = new(1, "S-1-5-21-1-2-3-1001");

    public static void Run()
    {
        Check.Eq(Delays(0, 0), "1,2", "tugagan jarayon qayta ishga tushadi (1 s, 2 s)");
        Check.Eq(Delays(0, 0, 0, 0, 0), "1,2,4,8,16", "crash-loop'da kutish ikki baravar oshadi");
        Check.Eq(Delays(0, 0, 0, 0, 0, 0, 0, 0), "1,2,4,8,16,30,30,30", "kutish 30 s da to'xtaydi");
        Check.Eq(Delays(0, 0, 0, 10_000, 0, 0), "1,2,4,1,2,4", "barqaror ishdan (≥ 5 s) keyin kutish 1 s ga qaytadi");
        Check.Eq(Delays(10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000), "1,1,1,1,1,1,1,1",
            "o'quvchi har 10 s da o'ldirsa har qayta ishga tushish 1 s dan keyin");
        Check.Eq(Delays(0, 0, 4_900, 5_000, 0), "1,2,4,1,2", "chegara: 4,9 s yiqilish, aynan 5 s ishga tushib olgan");
        StartFailures();
        ExitCodeAndNull();
        StopAndMove();
        KillFails();
    }

    // Har jarayon berilgan muddat yashaydi; qayta ishga tushishdan oldingi kutishlar (soniya) qaytariladi.
    private static string Delays(params long[] lifetimes)
    {
        var clock = new FakeClock();
        var n = 0;
        var sup = new Supervisor(() => new FakeChild(++n, lifetimes[n - 1]), clock);
        sup.Move(S1);
        var delays = new List<long>();
        sup.Step();
        for (var i = 0; i < lifetimes.Length; i++)
        {
            Require(sup.State == SupervisorState.Running, $"{i}: jarayon ishlamoqda");
            var child = (FakeChild)sup.Child!;
            clock.Advance(child.LifetimeMs);
            sup.Step();
            Require(sup.State == SupervisorState.Running, "jarayon tugamaguncha holat o'zgarmaydi");
            child.HasExited = true;
            sup.Step();
            Require(sup.State == SupervisorState.Backoff && child.Disposed, "tugagan jarayon yopiladi, kutish boshlanadi");
            var wait = sup.RetryAtMs - clock.MonotonicMs;
            clock.Advance(wait - 1);
            sup.Step();
            Require(sup.State == SupervisorState.Backoff && n == i + 1, "kutish tugaguncha qayta ishga tushirilmaydi");
            clock.Advance(1);
            if (i < lifetimes.Length - 1) sup.Step();
            delays.Add(wait / 1000);
        }
        return string.Join(',', delays);
    }

    private static void StartFailures()
    {
        var clock = new FakeClock();
        var sup = new Supervisor(() => throw new InvalidOperationException("sessiya yo'q"), clock);
        sup.Move(S1);
        var waits = new List<long>();
        for (var i = 0; i < 3; i++)
        {
            sup.Step();
            waits.Add((sup.RetryAtMs - clock.MonotonicMs) / 1000);
            clock.Advance(sup.RetryAtMs - clock.MonotonicMs);
        }
        Check.Eq(string.Join(',', waits), "1,2,4", "ishga tushmaslik ham tez yiqilish (1, 2, 4 s)");
        Check.True(sup.LastError is InvalidOperationException { Message: "sessiya yo'q" }, "oxirgi Start xatosi saqlanadi");
        Check.Eq(sup.State, SupervisorState.Backoff, "Start xatosidan keyin holat backoff");
    }

    private static void ExitCodeAndNull()
    {
        var clock = new FakeClock();
        var first = true;
        var sup = new Supervisor(() =>
        {
            if (!first) return null!;
            first = false;
            return new FakeChild(7) { ExitCode = 3 };
        }, clock);
        sup.Move(S1);
        sup.Step();
        ((FakeChild)sup.Child!).HasExited = true;
        sup.Step();
        Check.True(sup.LastError?.Message.Contains('3') == true, "nol bo'lmagan chiqish kodi LastError'da");
        clock.Advance(1000);
        sup.Step();
        Check.True(sup.LastError is InvalidOperationException && sup.State == SupervisorState.Backoff, "null jarayon xato hisoblanadi");
    }

    private static void StopAndMove()
    {
        var clock = new FakeClock();
        var started = new List<FakeChild>();
        Session? seen = null;
        Supervisor sup = null!;
        sup = new Supervisor(() =>
        {
            seen = sup.Session;
            var c = new FakeChild(started.Count + 1);
            started.Add(c);
            return c;
        }, clock);
        Check.Eq(sup.State, SupervisorState.Stopped, "sessiyasiz supervisor to'xtagan");
        sup.Step();
        Check.Eq(started.Count, 0, "to'xtagan supervisor jarayon ochmaydi");
        sup.Move(S1);
        Check.Eq(sup.State, SupervisorState.Starting, "Move(sessiya) -> starting");
        sup.Step();
        Check.True(sup.State == SupervisorState.Running && seen == S1, "jarayon yangi sessiyada ochiladi");
        // Crash-loop o'rtasida sessiya almashsa kutish 1 s dan qayta boshlanadi va yangi sessiyada darhol ochiladi.
        started[0].HasExited = true;
        sup.Step();
        clock.Advance(1000);
        sup.Step();
        started[1].HasExited = true;
        sup.Step();
        var s2 = new Session(2, "S-1-5-21-1-2-3-1002");
        sup.Move(s2);
        sup.Step();
        Check.True(sup.State == SupervisorState.Running && seen == s2 && started.Count == 3, "Move'dan keyin kutishsiz yangi sessiyada ochiladi");
        sup.Move(s2);
        Check.True(started[2].Kills == 0 && sup.State == SupervisorState.Running, "bir xil sessiyaga Move jarayonga tegmaydi");
        sup.Move(null);
        Check.True(started[2].Kills == 1 && started[2].Disposed && sup.State == SupervisorState.Stopped && sup.Child == null,
            "Move(null): jarayon o'ldiriladi, yopiladi, holat stopped");
        clock.Advance(60_000);
        sup.Step();
        Check.Eq(started.Count, 3, "stopped holatda qayta ishga tushirilmaydi");
    }

    private static void KillFails()
    {
        var clock = new FakeClock();
        var child = new FakeChild(9) { KillError = new UnauthorizedAccessException("access denied") };
        var sup = new Supervisor(() => child, clock);
        sup.Move(S1);
        sup.Step();
        sup.Move(null);
        Check.True(sup.State == SupervisorState.Stopped && child.Kills == 1 && child.Disposed && sup.LastError is UnauthorizedAccessException,
            "Kill xatosi saqlanadi, supervisor baribir to'xtaydi");
    }

    private static void Require(bool condition, string what)
    {
        if (!condition) throw new InvalidOperationException($"YIQILDI: {what}");
    }
}

internal sealed class FakeLegacy : ILegacyStack
{
    public volatile bool Value = true;
    public int Calls;
    public bool Present()
    {
        Interlocked.Increment(ref Calls);
        return Value;
    }
}

internal sealed class FakeHost : ISessionHost
{
    public Session? Current { get; set; } = new(1, "S-1-5-21-1-2-3-1001");
    public int Opens { get; private set; }
    public int Launches { get; private set; }
    public Session? Active() => Current;

    public IUiSession Open(Session session, PipeStudentUi ui)
    {
        Opens++;
        return new FakeUiSession(this);
    }

    private sealed class FakeUiSession(FakeHost host) : IUiSession
    {
        public IChildProcess Launch() => new FakeChild(++host.Launches);
        public void Dispose() { }
    }
}

// `NetSchoolHelper` yoki Electron turganda xizmat hech narsa qilmaydi: imzo ham, UI ham yo'q.
internal static class LegacyGateChecks
{
    // Wine/Windows: fail-closed yo'llar (eski stek, SCM, holat katalogi) haqiqiy API bilan ishlaydi.
    [SupportedOSPlatform("windows")]
    public static void RunWindows()
    {
        Check.True(!Scm.Exists("NetSchoolHelper"), "toza tizimda NetSchoolHelper SCM qaydi yo'q");
        Check.True(Scm.Exists("PlugPlay") || Scm.Exists("RpcSs"), "o'rnatilgan xizmat SCM'da topiladi (ijobiy nazorat)");
        Check.True(!new LegacyStack().Present(), "toza tizimda eski stek yo'q: darvoza ochiladi");

        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), $"ns-datadir-{Guid.NewGuid():N}");
        var service = Path.Combine(root, "service");
        try
        {
            Check.True(DataDir.EnsureProtected(service) == null && Directory.Exists(service), "yo'q holat katalogi (va ota katalog) yaratiladi");
            if (!DataDir.IsTrusted(service) && PipeChecks.IsWine)
            {
                Console.WriteLine("SKIP DataDir ishonch tekshiruvi: Wine fayl egasi/DACL'ni saqlamaydi (Fizik Windows)");
                return;
            }
            Check.True(DataDir.IsTrusted(root) && DataDir.IsTrusted(service), "yaratilgan kataloglar ishonchli (egasi BA, DACL himoyalangan)");
            Check.True(DataDir.EnsureProtected(service) == null && DataDir.IsTrusted(service), "ishonchli katalogda DACL qayta qo'yiladi");
            var weak = Directory.CreateDirectory(Path.Combine(root, "weak")).FullName;
            File.WriteAllText(Path.Combine(weak, "planted.txt"), "x");
            Check.True(!DataDir.IsTrusted(weak), "meros DACL'li katalog ishonchsiz");
            var aside = DataDir.EnsureProtected(weak);
            Check.True(aside != null && File.Exists(Path.Combine(aside, "planted.txt")) && DataDir.IsTrusted(weak) &&
                       !File.Exists(Path.Combine(weak, "planted.txt")), "ishonchsiz katalog chetga olinadi, o'rniga ishonchli yangisi yaratiladi");
        }
        finally
        {
            try { Directory.Delete(root, true); }
            catch (Exception) { }
        }
    }

    public static async Task RunAsync()
    {
        var ca = TestCa.Create("Gate CA");
        var heartbeats = 0;
        await using var hub = new TestHub(ca.Issue("localhost"), r =>
        {
            if (r.Method == "POST" && r.Path == "/api/v1/device/heartbeat") Interlocked.Increment(ref heartbeats);
            return r.Path.StartsWith("/api/v1/device/commands", StringComparison.Ordinal)
                ? TestReply.Json(200, """{"commands":[]}""") with { DelayMs = 200 }
                : r.Path == "/api/v1/device/heartbeat"
                    ? TestReply.Json(200, """{"heartbeatIntervalSeconds":10,"lesson":null}""")
                    : new TestReply(204, []);
        });
        var dir = Directory.CreateTempSubdirectory("ns-gate-").FullName;
        var clock = new FakeClock();
        var legacy = new FakeLegacy();
        var host = new FakeHost();
        var agents = 0;
        var service = new StudentService(legacy, host, ui =>
        {
            agents++;
            var client = new HubClient(hub.Origin, ca.Pem,
                new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            var overlay = new OverlayLease(clock, Path.Combine(dir, "overlay.json"), _ => { });
            var processor = new CommandProcessor(client, new OutcomeStore(Path.Combine(dir, "outcomes.json")), overlay, ui, null,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            var agent = new Agent(new AgentDeps(client, processor, overlay, ui, _ => Task.FromResult(new PlatformFacts(PlatformKind.Windows, "x64")))
            { Clock = clock });
            return (agent, client);
        }, clock);
        try
        {
            var tick = (long)service.Options.Tick.TotalMilliseconds;
            // 0, 60, 120 va 180-soniyadagi tekshiruvlar hammasi `true`: almashish oxirgi tekshiruvdan keyin (eng yomon holat).
            for (long t = 0; t <= 180_000; t += tick)
            {
                await service.TickAsync();
                clock.Advance(tick);
            }
            Check.Eq(legacy.Calls, 4, "eski stek har 60 s da tekshiriladi (0, 60, 120, 180 s)");
            Check.Eq(hub.Requests.Count, 0, "eski stek turganda 3 daqiqa davomida hubga bitta ham so'rov yo'q");
            Check.True(agents == 0 && host.Opens == 0 && host.Launches == 0, "eski stek turganda agent (kalit) ham, UI ham ishga tushmaydi");

            legacy.Value = false;
            var flipped = clock.MonotonicMs;
            long? firstHeartbeat = null;
            for (var i = 0; i < 200 && firstHeartbeat == null; i++)
            {
                await service.TickAsync();
                for (var wait = 0; wait < 20 && Volatile.Read(ref heartbeats) == 0 && agents > 0; wait++) await Task.Delay(50);
                if (Volatile.Read(ref heartbeats) > 0) firstHeartbeat = clock.MonotonicMs - flipped;
                clock.Advance(tick);
            }
            Check.True(firstHeartbeat is <= 60_000, $"eski stek yo'qolgach birinchi heartbeat ≤ 60 s ichida ({firstHeartbeat} ms)");
            Check.True(host.Opens == 1 && host.Launches == 1, "shundan keyin UI sessiyada ochiladi (quvur UI dan oldin)");

            legacy.Value = true;
            for (long t = 0; t <= 60_000; t += tick)
            {
                await service.TickAsync();
                clock.Advance(tick);
            }
            var before = hub.Requests.Count;
            await Task.Delay(300);
            Check.Eq(hub.Requests.Count, before, "eski stek qaytsa agent to'xtaydi: yangi so'rov yo'q");
            Check.Eq(service.Supervisor.State, SupervisorState.Stopped, "eski stek qaytsa UI to'xtatiladi");
        }
        finally
        {
            await service.ShutdownAsync();
            Directory.Delete(dir, true);
        }
    }
}
