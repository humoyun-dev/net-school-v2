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
        Recycle();
    }

    // Tirik, lekin ulanmagan UI: o'ldiriladi va tez yiqilish kabi kutiladi (1, 2, 4 s ...).
    private static void Recycle()
    {
        var clock = new FakeClock();
        var started = new List<FakeChild>();
        var sup = new Supervisor(() =>
        {
            var c = new FakeChild(started.Count + 1);
            started.Add(c);
            return c;
        }, clock);
        sup.Move(S1);
        var waits = new List<long>();
        for (var i = 0; i < 3; i++)
        {
            sup.Step();
            clock.Advance(20_000);
            sup.Recycle();
            waits.Add((sup.RetryAtMs - clock.MonotonicMs) / 1000);
            clock.Advance(sup.RetryAtMs - clock.MonotonicMs);
        }
        Check.True(started.All(c => c.Kills == 1 && c.Disposed) && string.Join(',', waits) == "1,2,4",
            $"Recycle UI ni o'ldiradi va kutish ikki baravar oshadi ({string.Join(',', waits)})");
        sup.Move(null);
        sup.Recycle();
        Check.Eq(sup.State, SupervisorState.Stopped, "to'xtagan supervisorda Recycle hech narsa qilmaydi");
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
    public volatile bool Registered;
    // So'rov xatosi (noma'lum javob): `Fail` ikkalasini, `FailRegistered` faqat qayd so'rovini.
    public volatile bool Fail, FailRegistered;
    public int Calls;
    public bool? HelperRegistered() => Fail || FailRegistered ? null : Registered;
    public bool? Present()
    {
        Interlocked.Increment(ref Calls);
        return Fail ? null : Value;
    }
}

internal sealed class FakeHost : ISessionHost
{
    public Session? Current { get; set; } = new(1, "S-1-5-21-1-2-3-1001");
    public bool Fail { get; set; }
    public int Opens { get; private set; }
    public int Launches { get; private set; }
    public List<FakeChild> Children { get; } = [];
    // true: ochilgan "UI" haqiqiy quvur juftligi orqali hello yuborib ulanadi.
    public bool Connect { get; set; }
    public System.IO.Pipes.NamedPipeClientStream? Link { get; private set; }
    private PipeStudentUi? _ui;
    public Session? Active() => Fail ? throw new InvalidOperationException("sessiya o'qilmadi") : Current;

    public IUiSession Open(Session session, PipeStudentUi ui)
    {
        Opens++;
        _ui = ui;
        return new FakeUiSession(this);
    }

    private FakeChild Launch()
    {
        var child = new FakeChild(++Launches);
        Children.Add(child);
        if (Connect)
        {
            var name = "ns-ui-" + Guid.NewGuid().ToString("N")[..12];
            var server = new System.IO.Pipes.NamedPipeServerStream(name, System.IO.Pipes.PipeDirection.InOut, 1,
                System.IO.Pipes.PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous);
            var client = new System.IO.Pipes.NamedPipeClientStream(".", name, System.IO.Pipes.PipeDirection.InOut, System.IO.Pipes.PipeOptions.Asynchronous);
            Task.WhenAll(server.WaitForConnectionAsync(), client.ConnectAsync(5_000)).GetAwaiter().GetResult();
            _ = _ui!.RunAsync(server, CancellationToken.None).ContinueWith(_ => server.Dispose(), TaskScheduler.Default);
            NetSchool.Device.Ipc.PipeFrame.WriteAsync(client, new NetSchool.Device.Ipc.HelloMessage { Version = "fake" }, ReadOnlyMemory<byte>.Empty)
                .GetAwaiter().GetResult();
            Link = client;
        }
        return child;
    }

    private sealed class FakeUiSession(FakeHost host) : IUiSession
    {
        public IChildProcess Launch() => host.Launch();
        public void Dispose() { }
    }
}

// Tirik, lekin xizmatga ulanmagan UI 15 s dan keyin qayta ochiladi va `UiDown` ko'rinadi (soxta soat).
internal static class UiWatchdogChecks
{
    public static async Task RunAsync()
    {
        var clock = new FakeClock();
        var host = new FakeHost();
        var service = new StudentService(new FakeLegacy { Value = false }, host, _ => null, clock);
        var tick = (long)service.Options.Tick.TotalMilliseconds;
        async Task For(long ms)
        {
            for (long t = 0; t < ms; t += tick)
            {
                await service.TickAsync();
                clock.Advance(tick);
            }
        }
        try
        {
            await For(14_500);
            Check.True(host.Launches == 1 && host.Children[0].Kills == 0 && !service.UiDown, "ulanmagan UI 15 s gacha tegilmaydi");
            await For(1_000);
            Check.True(host.Children[0].Kills == 1 && service.UiDown && service.Supervisor.State == SupervisorState.Backoff,
                "15 s ulanmagan UI o'ldiriladi, UiDown=true");
            await For(16_500);
            Check.True(host.Launches == 2 && host.Children[1].Kills == 1, "qayta ochilgan UI ham ulanmasa yana o'ldiriladi");
            Check.True(service.Supervisor.RetryAtMs - clock.MonotonicMs >= 1_000, "takroriy qayta ochish kutishi oshadi (2 s)");

            host.Connect = true;
            await For(5_000);
            for (var i = 0; i < 200; i++)
            {
                await service.TickAsync();
                if (!service.UiDown) break;
                await Task.Delay(10);
            }
            var connected = host.Children[^1];
            Check.True(!service.UiDown && connected.Kills == 0, "UI ulangach UiDown=false");
            await For(60_000);
            Check.True(connected.Kills == 0 && !service.UiDown && host.Launches == 3, "ulangan UI 60 s davomida qayta ochilmaydi");

            await host.Link!.DisposeAsync();
            for (var i = 0; i < 200; i++)
            {
                await service.TickAsync();
                await Task.Delay(10);
                if (!service.UiConnected) break;
            }
            await For(15_500);
            Check.True(connected.Kills == 1 && service.UiDown, "uzilgan va 15 s qaytmagan UI o'ldiriladi, UiDown=true");

            host.Current = null;
            await For(1_000);
            Check.True(!service.UiDown && service.Supervisor.State == SupervisorState.Stopped, "sessiyada foydalanuvchi yo'q: UI kerak emas, UiDown=false");
        }
        finally
        {
            host.Connect = false;
            await service.ShutdownAsync();
        }
    }
}

// `NetSchoolHelper` yoki Electron turganda xizmat hech narsa qilmaydi: imzo ham, UI ham yo'q.
internal static class LegacyGateChecks
{
    public static void RunPortable()
    {
        const string files = @"C:\Program Files";
        const string real = @"C:\Program Files\NetSchool\companion\NetSchool Companion.exe";
        Check.True(LegacyStack.IsCompanionImage(real, files), "Program Files'dagi Companion eski stek hisoblanadi");
        Check.True(LegacyStack.IsCompanionImage(real.ToUpperInvariant(), files + @"\") && LegacyStack.IsCompanionImage(@"\\?\" + real, files),
            "yo'l harf kattaligisiz va uzun yo'l prefiksisiz solishtiriladi");
        foreach (var fake in new[] { @"C:\Users\ali\Downloads\NetSchool Companion.exe", real + ".bak", @"D:\Program Files\NetSchool\companion\NetSchool Companion.exe",
                     @"C:\Program Files\NetSchool\NetSchool Companion.exe", "", null })
            Check.True(!LegacyStack.IsCompanionImage(fake, files), $"boshqa joydagi shu nomli exe darvozani yopmaydi: {fake ?? "null"}");

        StagedTreeChecks();

        (int, uint)[] ok = [(1, 1000), (1, 1000), (1, 5000)];
        Check.True(ProcessSecurity.RecoveryMatches(86_400, ok) && ProcessSecurity.RecoveryMatches(86_400, [.. ok, (1, 5000)]), "1/1/5 s recovery taniladi");
        Check.True(!ProcessSecurity.RecoveryMatches(0, ok) && !ProcessSecurity.RecoveryMatches(86_400, ok[..2]) &&
                   !ProcessSecurity.RecoveryMatches(86_400, [(0, 1000), (1, 1000), (1, 5000)]) && !ProcessSecurity.RecoveryMatches(86_400, [(1, 60_000), (1, 1000), (1, 5000)]),
            "recovery yo'q yoki boshqacha bo'lsa ogohlantiriladi");
        Check.True(ProcessSecurity.RecoveryMatches(ProcessSecurity.RecoveryResetSeconds, ProcessSecurity.RecoveryActions), "xizmat yozadigan recovery o'zi tekshiruvdan o'tadi");
        RecoveryEnsureChecks();
        RecoveryOrderCheck().GetAwaiter().GetResult();
    }

    private static void RecoveryEnsureChecks()
    {
        var warnings = new List<string>();
        var (writes, configured) = (0, false);
        ProcessSecurity.EnsureRecovery(() => configured, () => { writes++; configured = true; }, warnings.Add);
        Check.True(writes == 1 && warnings.Count == 0, "recovery yo'q bo'lsa yoziladi va qayta o'qiladi");
        ProcessSecurity.EnsureRecovery(() => true, () => writes++, warnings.Add);
        Check.True(writes == 1 && warnings.Count == 0, "sozlangan recovery qayta yozilmaydi");
        ProcessSecurity.EnsureRecovery(() => false, () => writes++, warnings.Add);
        Check.True(writes == 2 && warnings.Count == 1, "yozuv o'qilganda ko'rinmasa ogohlantiriladi");
        ProcessSecurity.EnsureRecovery(() => false, () => throw new System.ComponentModel.Win32Exception(5), warnings.Add);
        ProcessSecurity.EnsureRecovery(() => throw new System.ComponentModel.Win32Exception(124), () => writes++, warnings.Add);
        Check.True(writes == 2 && warnings.Count == 3, "yozish yoki o'qish xatosi ogohlantirish, xizmat yiqilmaydi");
    }

    // Recovery SCM "Running" deyilgandan keyin yoziladi (START_PENDING da SCM qulfida kutib qolishi mumkin) va startni to'smaydi.
    private static async Task RecoveryOrderCheck()
    {
        var started = new TaskCompletionSource();
        using var release = new ManualResetEventSlim();
        var ran = false;
        var pending = ProcessSecurity.AfterStartAsync(() => started.Task, () => { ran = true; release.Wait(); });
        Check.True(!ran && !pending.IsCompleted, "xizmat ishga tushmaguncha recovery chaqirilmaydi");
        started.SetResult();
        var recovery = await pending.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(!recovery.IsCompleted, "qotib qolgan recovery xizmat startini to'smaydi");
        release.Set();
        await recovery.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(ran, "start tugagach recovery chaqiriladi");
    }

    // `FakeCompanion` haqiqiy Program Files'dagi o'rnatilgan Companion'ni bosib ketmasin va o'chirmasin.
    private static void StagedTreeChecks()
    {
        var root = Directory.CreateTempSubdirectory("ns-staged-").FullName;
        try
        {
            var installed = Path.Combine(root, "NetSchool", "companion");
            Check.True(StagedTree.CanStage(installed), "yo'q katalog sinov uchun yaratilishi mumkin");
            Directory.CreateDirectory(installed);
            var realExe = Path.Combine(installed, "NetSchool Companion.exe");
            File.WriteAllText(realExe, "REAL");
            Check.True(!StagedTree.CanStage(installed), "mavjud o'rnatilgan katalog o'tkazib yuboriladi");
            Check.True(!StagedTree.CanStage(realExe), "mavjud fayl o'tkazib yuboriladi");
            using (var staged = new StagedTree())
            {
                var source = Path.Combine(root, "source.bin");
                File.WriteAllText(source, "TEST");
                Check.Throws<IOException>(() => staged.Copy(source, realExe), "mavjud faylni nusxa bosib ketmaydi");
                Check.Eq(File.ReadAllText(realExe), "REAL", "begona exe o'zgarmadi");
            }
            Check.True(File.Exists(realExe) && Directory.Exists(installed), "yaratmagan narsani Dispose o'chirmaydi");

            var fresh = Path.Combine(root, "x", "y", "companion");
            var keep = Path.Combine(root, "x", "keep.txt");
            Directory.CreateDirectory(Path.Combine(root, "x"));
            File.WriteAllText(keep, "K");
            var foreign = Path.Combine(fresh, "foreign.txt");
            using (var staged = new StagedTree())
            {
                staged.Create(fresh);
                var source = Path.Combine(root, "source.bin");
                staged.Copy(source, Path.Combine(fresh, "a.exe"));
                File.WriteAllText(foreign, "F");
            }
            Check.True(!File.Exists(Path.Combine(fresh, "a.exe")) && File.Exists(foreign) && File.Exists(keep),
                "faqat o'zi yaratgan fayl o'chadi, begona fayl va ota katalog qoladi");
            Directory.Delete(Path.Combine(root, "x", "y"), true);
            using (var staged = new StagedTree())
            {
                staged.Create(fresh);
                staged.Copy(Path.Combine(root, "source.bin"), Path.Combine(fresh, "b.exe"));
            }
            Check.True(!Directory.Exists(Path.Combine(root, "x", "y")) && Directory.Exists(Path.Combine(root, "x")) && File.Exists(keep),
                "o'zi yaratgan bo'sh kataloglar olib tashlanadi, avvaldan bor katalog qoladi");
        }
        finally { Directory.Delete(root, true); }
    }

    // Wine/Windows: fail-closed yo'llar (eski stek, SCM, holat katalogi) haqiqiy API bilan ishlaydi.
    [SupportedOSPlatform("windows")]
    public static void RunWindows()
    {
        Check.True(!Scm.Exists("NetSchoolHelper"), "toza tizimda NetSchoolHelper SCM qaydi yo'q");
        Check.True(Scm.Exists("PlugPlay") || Scm.Exists("RpcSs"), "o'rnatilgan xizmat SCM'da topiladi (ijobiy nazorat)");
        Check.True(new LegacyStack().Present() == false, "toza tizimda eski stek yo'q: darvoza ochiladi");
        try
        {
            Check.True(!ProcessSecurity.RecoveryConfigured("PlugPlay"), "recovery sozlanmagan xizmat taniladi");
            // Yozuv faqat shu yerda yaratilgan vaqtinchalik xizmatda: mavjud xizmat sozlamasiga tegilmaydi.
            var name = $"ns-recovery-{Guid.NewGuid():N}";
            var sc = Path.Combine(Environment.SystemDirectory, "sc.exe");
            void Sc(params string[] args)
            {
                using var process = System.Diagnostics.Process.Start(sc, args);
                process.WaitForExit();
                Check.Eq(process.ExitCode, 0, $"sc.exe {args[0]}");
            }
            Sc("create", name, "binPath=", sc, "start=", "demand");
            try
            {
                ProcessSecurity.EnsureRecovery(() => ProcessSecurity.RecoveryConfigured(name), () => ProcessSecurity.WriteRecovery(name), Console.WriteLine);
                Check.True(ProcessSecurity.RecoveryConfigured(name), "xizmat recovery'ni o'zi yozadi (haqiqiy ChangeServiceConfig2W)");
            }
            finally { Sc("delete", name); }
        }
        catch (System.ComponentModel.Win32Exception e) when (PipeChecks.IsWine)
        {
            Console.WriteLine($"SKIP recovery o'qish: Wine QueryServiceConfig2W ({e.NativeErrorCode})");
        }
        FakeCompanion();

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

    // O'quvchi Downloads'dan "NetSchool Companion.exe" ishga tushirsa darvoza ochiq qoladi; faqat Program Files'dagi exe yopadi.
    // Haqiqiy `%ProgramFiles%\NetSchool\companion` (eski Companion o'rnatilgan laboratoriya kompyuteri) sinovga tegmaydi:
    // u bor bo'lsa ijobiy nazorat o'tkazib yuboriladi; boshqa holda faqat sinov yaratgan fayl va kataloglar olib tashlanadi.
    [SupportedOSPlatform("windows")]
    private static void FakeCompanion()
    {
        var publish = AppContext.BaseDirectory;
        using var staged = new StagedTree();
        string Stage(string dir)
        {
            staged.Create(dir);
            foreach (var file in Directory.GetFiles(publish)) staged.Copy(file, Path.Combine(dir, Path.GetFileName(file)));
            var exe = Path.Combine(dir, "NetSchool Companion.exe");
            staged.Copy(Environment.ProcessPath!, exe);
            return exe;
        }
        var downloads = Path.Combine(Path.GetTempPath(), $"ns-downloads-{Guid.NewGuid():N}");
        var installed = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NetSchool", "companion");
        // Haqiqiy Companion o'rnatilgan kompyuterda `Present()` shundoq true: Downloads'dagi manfiy nazorat ham ma'nosiz,
        // shuning uchun bu qo'riqchi ikkala nazoratdan oldin turadi.
        if (!StagedTree.CanStage(installed))
        {
            Console.WriteLine($"SKIP soxta Companion nazoratlari: {installed} allaqachon bor (eski Companion o'rnatilgan; unga tegilmaydi)");
            return;
        }
        System.Diagnostics.Process? fake = null, real = null;
        try
        {
            fake = System.Diagnostics.Process.Start(Stage(downloads), "--child-sleep");
            Until(() => System.Diagnostics.Process.GetProcessesByName("NetSchool Companion").Length > 0, "soxta Companion jarayoni ishlamoqda");
            Check.True(new LegacyStack().Present() == false, "Downloads'dagi shu nomli exe darvozani yopmaydi");
            real = System.Diagnostics.Process.Start(Stage(installed), "--child-sleep");
            Until(() => new LegacyStack().Present() == true, "Program Files'dagi Companion darvozani yopadi (ijobiy nazorat)");
        }
        finally
        {
            foreach (var p in new[] { fake, real })
                if (p != null)
                {
                    try { p.Kill(); p.WaitForExit(5_000); }
                    catch (Exception) { }
                    p.Dispose();
                }
            // `staged` (using) faqat o'zi yaratganini o'chiradi.
        }
    }

    private static void Until(Func<bool> condition, string what)
    {
        for (var i = 0; i < 200 && !condition(); i++) Thread.Sleep(50);
        Check.True(condition(), what);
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
        PipeStudentUi? gateUi = null;
        var service = new StudentService(legacy, host, ui =>
        {
            agents++;
            gateUi = (PipeStudentUi)ui;
            var client = new HubClient(hub.Origin, ca.Pem,
                new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            var overlay = new OverlayLease(clock, Path.Combine(dir, "overlay.json"), _ => { });
            var processor = new CommandProcessor(client, new OutcomeStore(Path.Combine(dir, "outcomes.json")), overlay, ui, null,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            var agent = new Agent(new AgentDeps(client, processor, overlay, ui, _ => Task.FromResult(new PlatformFacts(PlatformKind.Windows, "x64")))
            { Clock = clock });
            // Agent to'xtaganda UI da lock qolib ketgan holat (oxirgi chiqarish): xizmat uni bo'shatishi kerak.
            return (agent, new LockLeftBehind(client, () => ui.Publish(PipeChecks.Status with { OverlayRemainingMs = 100_000 })));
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
            Check.True(gateUi!.Latest is { Overlay.Locked: false, OverlayRemainingMs: 0 }, "agent to'xtagach UI dagi lock bo'shatiladi (ijarani yangilovchi qolmadi)");
        }
        finally
        {
            await service.ShutdownAsync();
            Directory.Delete(dir, true);
        }
    }
}

// Sinov yaratgan fayl va kataloglar ro'yxati: Dispose faqat shularni, rekursivsiz o'chiradi (bor katalogga yoki boshqa fayllarga tegmaydi).
internal sealed class StagedTree : IDisposable
{
    private readonly List<string> _files = [];
    private readonly List<string> _dirs = [];

    // Yo'l yo'q bo'lsagina sinov uni o'zlashtiradi (mavjud fayl, katalog yoki havola o'tkazib yuboriladi).
    public static bool CanStage(string path) => !Directory.Exists(path) && !File.Exists(path);

    public void Create(string dir)
    {
        var missing = new Stack<string>();
        for (var d = dir; !string.IsNullOrEmpty(d) && !Directory.Exists(d); d = Path.GetDirectoryName(d)) missing.Push(d);
        foreach (var d in missing)
        {
            Directory.CreateDirectory(d);
            _dirs.Add(d);
        }
    }

    // Mavjud faylni bosmaydi (IOException).
    public void Copy(string source, string target)
    {
        File.Copy(source, target, overwrite: false);
        _files.Add(target);
    }

    public void Dispose()
    {
        foreach (var file in _files) Retry(() => File.Delete(file));
        // Ichida begona narsa bo'lsa katalog qoladi (rekursivsiz).
        for (var i = _dirs.Count - 1; i >= 0; i--)
        {
            try { Directory.Delete(_dirs[i], recursive: false); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    // Jarayon endi tugagan exe'ni Windows bir lahza ushlab turishi mumkin.
    private static void Retry(Action action)
    {
        for (var i = 0; i < 20; i++)
        {
            try { action(); return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(100); }
        }
    }
}

internal sealed class LockLeftBehind(IDisposable inner, Action after) : IDisposable
{
    public void Dispose()
    {
        inner.Dispose();
        after();
    }
}
