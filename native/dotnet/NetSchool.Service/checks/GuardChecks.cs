using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

// Guard protokoli, xizmat tomoni (`GuardLink`), guard tomoni (`GuardClient`), `HelperHost` va `StudentService` ulanishi.
// Haqiqiy SID tekshiruvi (ImpersonateNamedPipeClient, server PID) SYSTEM tokenini talab qiladi: bu yerda `IPeerIdentity` soxta.
internal static class GuardChecks
{
    private static readonly TimeSpan Beat = TimeSpan.FromMilliseconds(100), Stale = TimeSpan.FromMilliseconds(600), Retry = TimeSpan.FromMilliseconds(50);

    public static async Task RunAsync()
    {
        await Protocol();
        await LinkAndClient();
        await UntrustedPeers();
        await Silence();
        await Host();
        await InService();
        await LegacyQueryErrors();
    }

    // Wine/Windows: haqiqiy quvur, haqiqiy peer tekshiruvi, reyestr, hook. Wine'da bitta foydalanuvchi bor va SYSTEM tokeni yo'q:
    // bu yerda SYSTEM bo'lmagan peer rad etilishi ko'rinadi; SYSTEM qabul qilinishi fizik Windows'da.
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User!.Value;
        await RealPipe(sid);
        RealRegistry(sid);
        RealHook();
        if (PipeChecks.IsWine) SystemLaunch((uint)Process.GetCurrentProcess().SessionId);
        else Console.WriteLine("SKIP guard'ni sessiyaga ochish: tokenga sessiya yozish LocalSystem (SeTcbPrivilege) talab qiladi (SYSTEM yurishi)");
        Check.Eq(await GuardHost.RunAsync(), 1, "guard SYSTEM bo'lmagan tokenni rad etadi");
    }

    [SupportedOSPlatform("windows")]
    private static async Task RealPipe(string sid)
    {
        var name = Name();
        var sddl = $"D:P(A;;GA;;;{sid})";
        await using (var server = GuardPipe.CreateServer(name, sddl))
        {
            Check.Throws<Win32Exception>(() => GuardPipe.CreateServer(name, sddl).Dispose(), "band nomda ikkinchi server ochilmaydi (first instance)");
            var accept = server.WaitForConnectionAsync();
            await using var client = await GuardPipe.ConnectAsync(name, default);
            await accept;
            await client.WriteAsync("x\n"u8.ToArray());
            _ = await server.ReadAsync(new byte[2]);
            var seen = new ImpersonatedPeer().PeerSid(server.SafePipeHandle);
            Check.Eq(seen, sid, "ImpersonateNamedPipeClient mijoz SID'ini beradi (identification darajasi)");
            Check.Eq(new ServerProcessPeer().PeerSid(client.SafePipeHandle), sid, "server jarayoni SID'i olinadi");
            using var now = WindowsIdentity.GetCurrent();
            Check.Eq(now.User!.Value, sid, "impersonatsiyadan qaytildi");
        }

        // Haqiqiy tekshiruv SYSTEM bo'lmagan guard'ni uzadi.
        name = Name();
        var link = new GuardLink(new ImpersonatedPeer(), heartbeat: Beat, staleAfter: TimeSpan.FromMinutes(1));
        link.Set(true);
        using var stop = new CancellationTokenSource();
        var serving = link.RunAsync(() => GuardPipe.CreateServer(name, sddl), stop.Token);
        var hook = new FakeHook();
        var connects = 0;
        var guarding = new GuardClient(hook, new Peers("S-1-5-18"), ct =>
        {
            Interlocked.Increment(ref connects);
            return GuardPipe.ConnectAsync(name, ct);
        }, Stale, Retry).RunAsync(stop.Token);
        await Until(() => Volatile.Read(ref connects) >= 3, "SYSTEM bo'lmagan guard uzilib, qayta ulanib turadi");
        Check.Eq(link.Hook, "failed", "uning `active` hisoboti qabul qilinmaydi");
        await stop.CancelAsync();
        await Task.WhenAll(serving, guarding);
        Check.True(!hook.Installed, "to'xtaganda hook qolmaydi");
    }

    [SupportedOSPlatform("windows")]
    private static void RealRegistry(string sid)
    {
        var registry = new RegistryPolicy();
        var dir = Directory.CreateTempSubdirectory("ns-policy-").FullName;
        var policy = new PolicyJournal(registry, Path.Combine(dir, "policy-journal.json"));
        const string system = @"Software\Microsoft\Windows\CurrentVersion\Policies\System", machine = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";
        var user = $@"HKU\{sid}";
        try
        {
            registry.Write(user, system, "DisableTaskMgr", 0);
            registry.Write("HKLM", machine, "HideFastUserSwitching", uint.MaxValue);
            policy.Apply(sid);
            Check.True(registry.Read(user, system, "DisableTaskMgr") == 1 && registry.Read("HKLM", machine, "HideFastUserSwitching") == 1
                && registry.Read(user, system, "DisableChangePassword") == 1, "siyosat haqiqiy reyestrga yoziladi");
            policy.Restore();
            Check.True(registry.Read(user, system, "DisableTaskMgr") == 0 && registry.Read("HKLM", machine, "HideFastUserSwitching") == uint.MaxValue
                && registry.Read(user, system, "DisableChangePassword") == null && !policy.Pending, "avvalgi qiymatlar (DWORD max ham) qaytadi, yo'qlari o'chadi");
            using (var key = Microsoft.Win32.Registry.Users.CreateSubKey($@"{sid}\{system}"))
                key.SetValue("DisableLockWorkstation", "matn");
            Check.Throws<PolicyException>(() => policy.Apply(sid), "REG_DWORD bo'lmagan qiymat ustiga yozilmaydi");
            Check.Throws<IOException>(() => registry.Write(@"HKU\S-1-5-21-9-9-9-9999", system, "DisableTaskMgr", 1), "yuklanmagan hive yaratilmaydi");
            Check.Throws<ArgumentException>(() => registry.Read(@"HKCR\x", system, "x"), "begona root rad etiladi");
            var boot = RegistryPolicy.BootId(Environment.TickCount64, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            Check.True(boot.StartsWith("reg:", StringComparison.Ordinal) || boot.StartsWith("t:", StringComparison.Ordinal), $"boot identifikatori: {boot}");
        }
        finally
        {
            registry.Delete(user, system, "DisableTaskMgr");
            registry.Delete(user, system, "DisableLockWorkstation");
            registry.Delete("HKLM", machine, "HideFastUserSwitching");
            Directory.Delete(dir, recursive: true);
        }
    }

    [SupportedOSPlatform("windows")]
    private static unsafe void RealHook()
    {
        using var hook = new KeyboardHook();
        hook.Install();
        hook.Install();
        var before = KeyboardHook.Events;
        // Shift down/up: hech narsani to'smaydi, faqat callback chaqirilishini ko'rsatadi.
        var inputs = stackalloc Input[2] { new() { Type = 1, Key = 0x10 }, new() { Type = 1, Key = 0x10, Flags = 2 } };
        var sent = SendInput(2, inputs, sizeof(Input));
        for (var i = 0; i < 200 && KeyboardHook.Events == before; i++) Thread.Sleep(10);
        Console.WriteLine($"   SendInput={sent}, hook hodisalari={KeyboardHook.Events - before}");
        Check.True(sent == 0 || KeyboardHook.Events > before, "hook o'rnatildi; kiritish yuborilgan bo'lsa callback chaqirildi");
        hook.Uninstall();
        hook.Uninstall();
        Check.True(!hook.Done.IsCompleted, "hook oqimi tirik");
    }

    // SYSTEM-sessiyada ishga tushirishning mexanikasi (token nusxasi, sessiya raqami, himoyalangan jarayon, Job). SeTcbPrivilege'ning
    // haqiqiy ta'siri va guard'ning SYSTEM bo'lib chiqishi fizik Windows'da.
    [SupportedOSPlatform("windows")]
    public static void SystemLaunch(uint session)
    {
        var launcher = new SessionLauncher(Environment.ProcessPath!);
        Check.Throws<ArgumentException>(() => launcher.StartSystem("guard.exe", 1, "--guard"), "nisbiy exe yo'li rad etiladi");
        using var child = launcher.StartSystem(Environment.ProcessPath!, session, "--child-sleep");
        Thread.Sleep(500);
        Check.True(!child.HasExited, "guard yo'li bilan jarayon ochildi va ishlayapti");
        using (var started = Process.GetProcessById(child.Id)) Check.Eq((uint)started.SessionId, session, "jarayon so'ralgan sessiyada");
        child.Kill();
        for (var i = 0; i < 200 && !child.HasExited; i++) Thread.Sleep(10);
        Check.True(child.HasExited, "Job bilan o'ldiriladi");
    }

    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct Input
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(12)] public uint Flags;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern unsafe uint SendInput(uint count, Input* inputs, int size);

    private static async Task Protocol()
    {
        Check.True(GuardProtocol.Command(true).AsSpan().SequenceEqual("{\"locked\":true}\n"u8)
            && GuardProtocol.Command(false).AsSpan().SequenceEqual("{\"locked\":false}\n"u8)
            && GuardProtocol.Report("off").AsSpan().SequenceEqual("{\"hook\":\"off\"}\n"u8), "guard xabarlari Go formatida");
        Check.True(GuardProtocol.DecodeCommand("{\"locked\":true}\n"u8.ToArray()) && !GuardProtocol.DecodeCommand("{\"locked\":false}"u8.ToArray()), "buyruq o'qiladi");
        foreach (var bad in new[] { "{}", "{\"locked\":1}", "{\"locked\":true,\"x\":1}", "{\"x\":true}", "{\"locked\":true}{\"locked\":false}", "[]", "true", "" })
            Check.Throws<InvalidDataException>(() => GuardProtocol.DecodeCommand(System.Text.Encoding.UTF8.GetBytes(bad)), $"buyruq rad etiladi: {bad}");
        foreach (var bad in new[] { "{}", "{\"hook\":\"on\"}", "{\"hook\":true}", "{\"hook\":\"off\",\"x\":1}" })
            Check.Throws<InvalidDataException>(() => GuardProtocol.DecodeReport(System.Text.Encoding.UTF8.GetBytes(bad)), $"hisobot rad etiladi: {bad}");
        await Check.ThrowsAsync<InvalidDataException>(async () => await GuardProtocol.ReadLineAsync(new MemoryStream(new byte[300]), default), "256 baytdan uzun qator rad etiladi");
        await Check.ThrowsAsync<EndOfStreamException>(async () => await GuardProtocol.ReadLineAsync(new MemoryStream("{"u8.ToArray()), default), "yarim qator: uzilish");
        using var handle = new SafePipeHandle(0, false);
        Check.True(GuardProtocol.Trusted(new Peers("S-1-5-18"), handle), "SYSTEM peer qabul qilinadi");
        foreach (var sid in new[] { "S-1-5-21-1-2-3-1001", "S-1-5-32-544", "S-1-5-19", "", null })
            Check.True(!GuardProtocol.Trusted(new Peers(sid), handle), $"peer rad etiladi: {sid ?? "null"}");
        Check.True(!GuardProtocol.Trusted(new Peers("S-1-5-18") { Fail = true }, handle), "peer aniqlanmasa rad etiladi");
        Check.Eq(GuardProtocol.Sddl, "D:P(A;;GA;;;SY)", "quvur faqat SYSTEM uchun");
    }

    private static async Task LinkAndClient()
    {
        var name = Name();
        var link = new GuardLink(new Peers("S-1-5-18"), heartbeat: Beat, staleAfter: Stale);
        Check.Eq(link.Hook, "off", "guard yo'q, qulf yo'q: hook off");
        link.Set(true);
        Check.Eq(link.Hook, "failed", "guard yo'q, qulf bor: hook failed");
        link.Set(false);

        var hook = new FakeHook();
        var client = new GuardClient(hook, new Peers("S-1-5-18"), Connect(name), Stale, Retry);
        using var service = new CancellationTokenSource();
        using var guard = new CancellationTokenSource();
        var serving = link.RunAsync(Server(name), service.Token);
        var guarding = client.RunAsync(guard.Token);

        link.Set(true);
        await Until(() => hook.Installed && link.Hook == "active", "bloklash: hook o'rnatiladi va xizmat `active` ko'radi");
        var installs = hook.Installs;
        await Until(() => hook.Installs >= installs + 3, "har heartbeat'da hook yangilanadi");
        link.Set(false);
        await Until(() => !hook.Installed && link.Hook == "off", "ochilganda hook olinadi");

        hook.Fail = true;
        link.Set(true);
        await Until(() => link.Hook == "failed", "hook o'rnatilmasa `failed`");
        hook.Fail = false;
        await Until(() => link.Hook == "active", "keyingi heartbeat qayta o'rnatadi");

        // Guard o'ladi: xizmat qulf paytida `failed` deydi.
        await guard.CancelAsync();
        await guarding;
        Check.True(!hook.Installed, "guard to'xtaganda hook olinadi");
        await Until(() => link.Hook == "failed", "guard uzilsa bloklash paytida `failed`");

        // Qayta ochilgan guard o'sha quvurga ulanadi.
        using var second = new CancellationTokenSource();
        guarding = client.RunAsync(second.Token);
        await Until(() => hook.Installed && link.Hook == "active", "yangi guard ulanadi va hook tiklanadi");

        // Xizmat o'ladi (qulf paytida): guard hook'ni darhol oladi.
        await service.CancelAsync();
        await serving;
        await Until(() => !hook.Installed, "quvur uzilsa guard hook'ni oladi");
        await second.CancelAsync();
        await guarding;
    }

    private static async Task UntrustedPeers()
    {
        // Xizmat tomoni: SYSTEM bo'lmagan mijozning hisobotiga ishonilmaydi va u uziladi.
        // Jimlik muddati uzun: uzilishning yagona sababi shaxs bo'lsin.
        var name = Name();
        var link = new GuardLink(new Peers("S-1-5-21-1-2-3-1001"), heartbeat: Beat, staleAfter: TimeSpan.FromMinutes(1));
        link.Set(true);
        using var service = new CancellationTokenSource();
        var serving = link.RunAsync(Server(name), service.Token);
        await using (var intruder = await Connect(name)(default))
        {
            _ = await GuardProtocol.ReadLineAsync(intruder, default);
            await intruder.WriteAsync(GuardProtocol.Report("active"));
            var closed = false;
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try
            {
                while (true) await GuardProtocol.ReadLineAsync(intruder, limit.Token);
            }
            catch (Exception e) when (e is EndOfStreamException or IOException) { closed = true; }
            catch (OperationCanceledException) { }
            Check.True(closed && link.Hook == "failed", "SYSTEM bo'lmagan guard uziladi, `active` qabul qilinmaydi");
        }
        await service.CancelAsync();
        await serving;

        // Guard tomoni: server SYSTEM bo'lmasa hech qanday buyruq bajarilmaydi.
        name = Name();
        link = new GuardLink(new Peers("S-1-5-18"), heartbeat: Beat, staleAfter: Stale);
        link.Set(true);
        var hook = new FakeHook();
        var peers = new Peers("S-1-5-21-1-2-3-1001");
        var client = new GuardClient(hook, peers, Connect(name), Stale, Retry);
        using var both = new CancellationTokenSource();
        serving = link.RunAsync(Server(name), both.Token);
        var guarding = client.RunAsync(both.Token);
        await Until(() => peers.Calls >= 3, "guard soxta serverga qayta ulanib ko'radi");
        Check.True(hook.Installs == 0 && link.Hook == "failed", "SYSTEM bo'lmagan server hook'ni boshqara olmaydi");
        await both.CancelAsync();
        await Task.WhenAll(serving, guarding);
    }

    private static async Task Silence()
    {
        // Osilgan xizmat: bitta buyruqdan keyin jim. Guard 15 s (sinovda 0,6 s) da hook'ni oladi.
        var name = Name();
        var hook = new FakeHook();
        using var stop = new CancellationTokenSource();
        await using (var server = Server(name)())
        {
            var client = new GuardClient(hook, new Peers("S-1-5-18"), Connect(name), Stale, Retry);
            var guarding = client.RunAsync(stop.Token);
            await server.WaitForConnectionAsync();
            await server.WriteAsync(GuardProtocol.Command(true));
            _ = await GuardProtocol.ReadLineAsync(server, default);
            Check.True(hook.Installed, "buyruq bajarildi");
            var from = Environment.TickCount64;
            await Until(() => !hook.Installed, "jim xizmat: hook olinadi");
            Check.True(Environment.TickCount64 - from >= 400, "hook jimlik muddatidan oldin olinmaydi");
            await stop.CancelAsync();
            await guarding;
        }

        // Osilgan guard: xizmat uni jimlik muddatidan keyin uzadi.
        name = Name();
        var link = new GuardLink(new Peers("S-1-5-18"), heartbeat: Beat, staleAfter: Stale);
        link.Set(true);
        using var service = new CancellationTokenSource();
        var serving = link.RunAsync(Server(name), service.Token);
        await using (var mute = await Connect(name)(default))
        {
            var closed = false;
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try
            {
                while (true) await GuardProtocol.ReadLineAsync(mute, limit.Token);
            }
            catch (Exception e) when (e is EndOfStreamException or IOException) { closed = true; }
            Check.True(closed && link.Hook == "failed", "jim guard uziladi");
        }
        await service.CancelAsync();
        await serving;
    }

    internal static readonly Session Student = new(1, "S-1-5-21-1-2-3-1001"), Other = new(2, "S-1-5-21-1-2-3-1002");

    internal sealed class Rig : IDisposable
    {
        public readonly FakeClock Clock = new();
        public readonly FakeHelperHub Hub = new();
        public readonly FakePolicyHub PolicyHub = new();
        public readonly MemoryRegistry Registry = new();
        public readonly List<(uint Session, FakeChild Child)> Guards = [];
        public readonly string Dir = Directory.CreateTempSubdirectory("ns-guard-").FullName;
        public readonly string Pipe = Name();
        public readonly PolicyJournal Policy;
        public readonly HelperHost Host;
        public readonly FakeProcessTable Processes = new();
        public readonly FakeFilter Filter = new();
        // Go helper egalikni olganda chaqiriladi (brauzer jurnali eskiradi).
        public int HandedOver;
        public string CadJournal => Path.Combine(Dir, "cad-journal.json");

        public Rig()
        {
            Policy = new PolicyJournal(Registry, Path.Combine(Dir, "policy-journal.json"));
            CadGuard Cad() => new(Filter, CadJournal);
            var allow = ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", "", 400);
            Host = new HelperHost(Policy, Cad,
                guard => new HelperLoop(Hub, new LockLease(Clock, () => "reg:1", new LockFile(Path.Combine(Dir, "lock.json"))), Policy, guard,
                    new ProcScanner(Processes, allow, 400, TimeSpan.FromMilliseconds(20)), new FakeShell(), Cad(), Clock, "1", () => true,
                    os: new OsPolicyAgent(PolicyHub, new OsEngine(null, null, Path.Combine(Dir, "os-state.json")),
                        _ => new ConsoleUser(Student.UserSid, "s", false), Path.Combine(Dir, "baseline.json"), Clock)),
                () => true, new Peers("S-1-5-18"), Server(Pipe),
                session =>
                {
                    var child = new FakeChild(Guards.Count + 1);
                    Guards.Add((session, child));
                    return child;
                }, Clock, handedOver: () => HandedOver++);
        }

        public bool Journal => File.Exists(Path.Combine(Dir, "policy-journal.json"));
        public bool LockJson => File.Exists(Path.Combine(Dir, "lock.json"));

        public async Task Until(Func<bool> done, string what, Session? session = null)
        {
            for (var i = 0; i < 500 && !done(); i++)
            {
                Clock.Advance(100);
                Host.Step(session ?? Student, true);
                await Task.Delay(10);
            }
            Check.True(done(), what);
        }

        public void Dispose()
        {
            Host.Suspend(handOver: true);
            Directory.Delete(Dir, recursive: true);
        }
    }

    private static async Task Host()
    {
        using var rig = new Rig();
        Check.True(rig.Host.HardLock is { Enforced: false, Reason: "hook_unavailable" } && !rig.Host.Active, "ishga tushmagan helper: hook_unavailable");
        rig.Host.Step(Student, true);
        Check.True(rig.Host.Active && rig.Guards is [{ Session: 1 }], "birinchi qadam: guard shu sessiyada ochiladi");

        var hook = new FakeHook();
        using var stop = new CancellationTokenSource();
        var guarding = new GuardClient(hook, new Peers("S-1-5-18"), Connect(rig.Pipe), Stale, Retry).RunAsync(stop.Token);
        rig.Hub.State = new HelperLockState { Locked = true, Sequence = "5", LeaseSeconds = 120 };
        await rig.Until(() => rig.Host.Enforcement == Enforcement.Hard && hook.Installed, "hub bloklaydi: hook va siyosat bilan `hard`");
        Check.True(rig.Journal && rig.LockJson && rig.Registry.Values.Count == 6, "siyosat va jurnal yozildi");

        rig.Host.Step(Other, true);
        Check.True(rig.Guards is [{ Child.Kills: 1 }, { Session: 2, Child.Kills: 0 }], "sessiya almashsa guard ko'chiriladi");
        rig.Host.Step(null, false);
        Check.True(rig.Guards is [_, { Child.Kills: 1 }], "sessiya yo'q: guard o'ldiriladi");
        await rig.Until(() => rig.Host.Enforcement == Enforcement.Hard, "sessiya qaytsa yana `hard`");

        // Go helper qaytdi: hech narsaga tegilmaydi, faqat guard va quvur bo'shatiladi.
        rig.Host.Suspend(handOver: true);
        Check.True(!rig.Host.Active && rig.Guards[^1].Child.Kills == 1 && rig.Journal && rig.LockJson && rig.Registry.Values.Count == 6,
            "Go'ga topshirish: siyosat va jurnal joyida, guard o'ldirildi");
        await GuardChecks.Until(() => !hook.Installed, "topshirishda hook olinadi");
        await stop.CancelAsync();
        await guarding;
        await using (Server(rig.Pipe)()) Check.True(true, "quvur nomi bo'shatildi");
        rig.Host.Suspend(handOver: true);
        Check.True(rig.Journal, "Go qaydi turganda qoldiq ham qaytarilmaydi");
        rig.Host.Suspend(handOver: false);
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0 && rig.LockJson, "Go yo'q eski stekda qoldiq siyosat qaytariladi, lock.json qoladi");

        // Qulagan xizmatdan qolgan Keyboard Filter: Go qaydi yo'q bo'lsagina qaytariladi.
        File.WriteAllText(rig.CadJournal, "{\"state\":\"blocked\"}");
        rig.Filter.Calls.Clear();
        rig.Host.Suspend(handOver: true);
        Check.True(File.Exists(rig.CadJournal) && rig.Filter.Calls.Count == 0, "Go qaydi turganda Keyboard Filter'ga tegilmaydi");
        rig.Filter.UnblockFails = true;
        rig.Host.Suspend(handOver: false);
        Check.True(File.Exists(rig.CadJournal), "qaytarish yiqilsa jurnal qoladi");
        rig.Filter.UnblockFails = false;
        rig.Host.Suspend(handOver: false);
        Check.True(!File.Exists(rig.CadJournal) && rig.Filter.Calls[^1] == "unblock", "keyingi eski stek tekshiruvi filtrni qaytaradi");

        // Qayta ishga tushish: shu boot'dagi lock hub javobisiz tiklanadi.
        rig.Hub.Offline = true;
        await rig.Until(() => rig.Journal && rig.Registry.Values.Count == 6, "qayta yoqilganda saqlangan lock tiklanadi");
        rig.Host.Suspend(handOver: false);
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "to'xtashda siyosat qaytariladi");

        // Eski stek turganda ham lock muddati keyingi ishga tushishda to'g'ri hisoblanadi.
        rig.Clock.Advance(121_000);
        rig.Host.Step(Student, true);
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0 && !rig.LockJson, "muddati o'tgan lock tiklanmaydi");
    }

    private static async Task InService()
    {
        using var rig = new Rig();
        var legacy = new FakeLegacy { Value = false };
        var host = new FakeHost();
        var web = new FakeWebPipe();
        var service = new StudentService(legacy, host, _ => null, rig.Clock, helper: rig.Host, web: web);
        rig.Hub.State = new HelperLockState { Locked = true, Sequence = "1", LeaseSeconds = 3600 };
        for (var i = 0; i < 20; i++)
        {
            await service.TickAsync();
            rig.Clock.Advance(500);
        }
        Check.True(rig.Host.Active && rig.Guards is [{ Session: 1 }] && rig.Journal, "eski stek yo'q: xizmat sikli helper'ni yuritadi");
        Check.True(web.Last == host.Current && rig.HandedOver == 0, "eski stek yo'q: web quvuri konsol sessiyasida");

        // Konsol sessiyasini o'qish yiqilsa ham lease tugaydi.
        host.Fail = true;
        rig.Hub.Offline = true;
        rig.Clock.Advance(3_600_000);
        await Check.ThrowsAsync<InvalidOperationException>(service.TickAsync, "sessiya o'qish xatosi yuqoriga chiqadi");
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "UI yo'li yiqilsa ham lease muddati ishlaydi va siyosat qaytariladi");
        host.Fail = false;
        rig.Hub.Offline = false;
        rig.Hub.State = new HelperLockState { Locked = true, Sequence = "2", LeaseSeconds = 3600 };
        for (var i = 0; i < 40; i++)
        {
            await service.TickAsync();
            rig.Clock.Advance(500);
        }
        Check.True(rig.Journal, "qayta bloklandi");

        // Go helper qayta o'rnatildi.
        (legacy.Value, legacy.Registered) = (true, true);
        rig.Clock.Advance(60_000);
        await service.TickAsync();
        await service.TickAsync();
        Check.True(!rig.Host.Active && rig.Journal && rig.Registry.Values.Count == 6, "NetSchoolHelper qaydi: helper to'xtaydi, jurnal Go'ga qoladi");
        Check.True(web.Last == null && rig.HandedOver > 0, "NetSchoolHelper qaydi: web quvuri yopiladi, brauzer jurnali unutiladi");
        var handedOver = rig.HandedOver;

        // Faqat Electron qoldi: Go yo'q, qoldiq siyosat qaytariladi.
        legacy.Registered = false;
        rig.Clock.Advance(60_000);
        await service.TickAsync();
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "Go qaydi yo'q: qoldiq siyosat qaytariladi");
        Check.True(web.Last == null && rig.HandedOver == handedOver, "faqat Electron: web quvuri yopiq, jurnal saqlanadi");

        legacy.Value = false;
        for (var i = 0; i < 3; i++)
        {
            rig.Clock.Advance(60_000);
            await service.TickAsync();
        }
        rig.Hub.State = new HelperLockState { Locked = true, Sequence = "3", LeaseSeconds = 3600 };
        for (var i = 0; i < 40; i++)
        {
            await service.TickAsync();
            rig.Clock.Advance(500);
        }
        Check.True(rig.Host.Active && rig.Journal, "eski stek ketdi: helper qayta yuradi");
        await service.ShutdownAsync();
        Check.True(!rig.Host.Active && !rig.Journal && rig.Registry.Values.Count == 0 && rig.LockJson, "xizmat to'xtashi: siyosat qaytariladi, lock.json qoladi");
    }

    // SCM so'rovi xato bersa javob "noma'lum": oxirgi holat saqlanadi, qulf ochilmaydi va qoldiq siyosat abadiy qolmaydi.
    private static async Task LegacyQueryErrors()
    {
        using var rig = new Rig();
        var legacy = new FakeLegacy { Value = false };
        var service = new StudentService(legacy, new FakeHost(), _ => null, rig.Clock, helper: rig.Host);
        rig.Hub.State = new HelperLockState { Locked = true, Sequence = "1", LeaseSeconds = 3600 };
        async Task For(StudentService on, int ticks)
        {
            for (var i = 0; i < ticks; i++)
            {
                await on.TickAsync();
                rig.Clock.Advance(500);
            }
        }
        bool StillLocked(StudentService on) => rig.Host.Active && rig.Journal && rig.Registry.Values.Count == 6 && on.Supervisor.Session == Student;
        // STOP
        await For(service, 20);
        Check.True(StillLocked(service), "tayyorgarlik: bloklangan");
        legacy.Fail = true;
        await service.ShutdownAsync();
        Check.True(!rig.Host.Active && !rig.Journal && rig.Registry.Values.Count == 0, "to'xtashda so'rov xato bersa ham siyosat qaytariladi");
        // STOP-END

        legacy.Fail = false;
        service = new StudentService(legacy, new FakeHost(), _ => null, rig.Clock, helper: rig.Host);
        await For(service, 20);
        var guards = rig.Guards.Count;
        Check.True(StillLocked(service), "qayta bloklandi");

        legacy.Fail = true;
        await For(service, 400);
        Check.True(StillLocked(service) && rig.Guards.Count == guards && rig.Guards[^1].Child.Kills == 0, "qulf paytida so'rovlar xato bersa (3 daqiqa) qulf qoladi");

        // Eski stek topildi, lekin qayd so'rovi xato: kimga tegishli ekani noma'lum, hech narsa to'xtatilmaydi.
        (legacy.Fail, legacy.Value, legacy.FailRegistered) = (false, true, true);
        await For(service, 130);
        Check.True(StillLocked(service), "faqat qayd so'rovi xato bersa ham qulf qoladi");

        // Birinchi so'rovning o'zi xato (oxirgi javob yo'q): Go helper turgan bo'lishi mumkin, shuning uchun hech narsa
        // boshlanmaydi va jurnal/lock.json'ga tegilmaydi (saqlangan lock erta ham ochilmaydi). Javob kelgach tiklanadi.
        rig.Host.Suspend(handOver: true); // qulash: jurnal va lock.json qoladi
        (legacy.Value, legacy.FailRegistered, legacy.Fail) = (false, false, true);
        rig.Hub.Offline = true;
        var blind = new FakeHost();
        var agents = 0;
        Func<IStudentUi, (Agent, IDisposable)?> counted = _ =>
        {
            agents++;
            return null;
        };
        service = new StudentService(legacy, blind, counted, rig.Clock, helper: rig.Host);
        var values = rig.Registry.Values.Count;
        await For(service, 4);
        Check.True(!rig.Host.Active && agents == 0 && blind.Opens == 0 && blind.Launches == 0 && rig.Journal && rig.LockJson && rig.Registry.Values.Count == values,
            "birinchi so'rov xato: agent, UI va bloklash boshlanmaydi, jurnal va lock.json o'z joyida");
        legacy.Fail = false;
        await For(service, 1);
        Check.True(rig.Host.Active && agents == 1, "birinchi muvaffaqiyatli javob keyingi qadamdayoq qo'llanadi (60 s kutmasdan)");
        await For(service, 2);
        Check.True(StillLocked(service), "javob kelgach saqlangan lock tiklanadi");
        rig.Clock.Advance(3_600_000);
        await For(service, 2);
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "muddat tugab siyosat qaytariladi");
        await service.ShutdownAsync();

        legacy.Fail = true;
        (agents, blind) = (0, new FakeHost());
        service = new StudentService(legacy, blind, counted, rig.Clock, helper: rig.Host);
        await For(service, 2);
        (legacy.Fail, legacy.Value, legacy.Registered) = (false, true, true);
        await For(service, 1);
        Check.True(!rig.Host.Active && agents == 0 && blind.Opens == 0, "birinchi javob \"eski stek bor\": hech narsa boshlanmaydi");
        await service.ShutdownAsync();
        legacy.Registered = false;

        // Go helper holati noma'lum (birinchi so'rov yoki faqat qayd so'rovi xato): OS siyosati boshlanmaydi; "yo'q" javobi kelishi bilan yuradi.
        foreach (var (present, fail, failRegistered) in new[] { (false, true, false), (true, false, true) })
        {
            (legacy.Value, legacy.Fail, legacy.FailRegistered) = (present, fail, failRegistered);
            var pipe = new FakeWebPipe();
            service = new StudentService(legacy, new FakeHost(), _ => null, rig.Clock, helper: rig.Host, web: pipe);
            var fetched = rig.PolicyHub.Fetches;
            await For(service, 4);
            Check.True(!rig.Host.Active && rig.PolicyHub.Fetches == fetched, "Go helper holati noma'lum: bloklash va OS siyosati boshlanmaydi");
            Check.True(pipe.Last == null, "Go helper holati noma'lum: web quvuri ochilmaydi");
            (legacy.Value, legacy.Fail, legacy.FailRegistered) = (false, false, false);
            await For(service, 2);
            Check.True(rig.PolicyHub.Fetches > fetched, "eski stek yo'qligi ma'lum: OS siyosati olinadi");
            Check.True(pipe.Last != null, "eski stek yo'qligi ma'lum: web quvuri ochiladi");
            await service.ShutdownAsync();
        }
    }

    internal static string Name() => "ns-guard-" + Guid.NewGuid().ToString("N")[..12];

    private static Func<NamedPipeServerStream> Server(string name) =>
        () => new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);

    private static Func<CancellationToken, Task<PipeStream>> Connect(string name) => async ct =>
    {
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        try { await client.ConnectAsync(2_000, ct); }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
        return client;
    };

    internal static async Task Until(Func<bool> done, string what)
    {
        for (var i = 0; i < 500 && !done(); i++) await Task.Delay(10);
        Check.True(done(), what);
    }

    private sealed class Peers(string? sid) : IPeerIdentity
    {
        public bool Fail;
        public volatile int Calls;
        public string? PeerSid(SafePipeHandle h)
        {
            Calls++;
            return Fail ? throw new InvalidOperationException("token yo'q") : sid;
        }
    }

    private sealed class FakeHook : IKeyboardHook
    {
        public volatile bool Installed, Fail;
        public volatile int Installs;
        public void Install()
        {
            if (Fail) throw new InvalidOperationException("hook rad etildi");
            Installed = true;
            Installs++;
        }
        public void Uninstall() => Installed = false;
    }

    internal sealed class FakePolicyHub : IPolicyHub
    {
        public int Fetches;
        public Task<byte[]> PolicyAsync()
        {
            Fetches++;
            return Task.FromException<byte[]>(new IOException("offline"));
        }
        public Task ReceiptAsync(byte[] body) => Task.CompletedTask;
    }

    internal sealed class FakeHelperHub : IHelperHub
    {
        public HelperLockState State = new() { Locked = false, Sequence = null, LeaseSeconds = 120 };
        public bool Offline;
        public Task<HelperLockState> LockStateAsync() => Offline ? Task.FromException<HelperLockState>(new IOException("hub yo'q")) : Task.FromResult(State);
        public Task ReportAsync(HelperStatus status) => Task.CompletedTask;
    }

    private sealed class FakeShell : IShell
    {
        public bool Running(uint session) => true;
        public void Ensure(uint session, string userSid) { }
    }

    internal sealed class FakeFilter : IKeyboardFilter
    {
        public bool UnblockFails;
        public readonly List<string> Calls = [];
        public Task<(bool Available, string Reason)> AvailableAsync(CancellationToken token) => Task.FromResult((true, ""));
        public Task BlockAsync(CancellationToken token) => Record("block", false);
        public Task UnblockAsync(CancellationToken token) => Record("unblock", UnblockFails);
        private Task Record(string call, bool fail)
        {
            Calls.Add(call);
            return fail ? Task.FromException(new IOException("boom")) : Task.CompletedTask;
        }
    }

    internal sealed class MemoryRegistry : IRegistry
    {
        public readonly Dictionary<(string, string, string), uint> Values = [];
        public uint? Read(string root, string key, string name) => Values.TryGetValue((root, key, name), out var value) ? value : null;
        public void Write(string root, string key, string name, uint value) => Values[(root, key, name)] = value;
        public void Delete(string root, string key, string name) => Values.Remove((root, key, name));
    }
}
