using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using Microsoft.Win32;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

// Soxta SCM va disk: Go helper, Electron qoldiqlari va shaxs fayllari. `FailAt`: shuncha o'zgartiruvchi amaldan keyin
// elektr uziladi (amal bajarilmaydi).
internal sealed class FakeCutover : ICutoverHost
{
    public bool? Registered = true;
    public bool Running = true, Disabled, Identity = true, Profile = true, Reachable = true, Busy, Electron = true, StopHangs, LeftoversFail;
    public readonly List<string> Calls = [];
    public int FailAt = -1, FileFailures;
    private int _mutations;

    private void Mutate(string call)
    {
        if (++_mutations == FailAt) throw new IOException("elektr uzildi");
        Calls.Add(call);
    }

    public bool? HelperRegistered() => Registered;
    public bool Leftovers() => LeftoversFail ? throw new UnauthorizedAccessException("reyestr") : Electron;
    public bool HasIdentity() => Identity;
    public bool ProfileUsable() => Profile;
    public Task<bool> HubReachableAsync()
    {
        Calls.Add("probe");
        return Task.FromResult(Reachable);
    }
    public bool InstallerBusy() => Busy;
    public bool HelperDisabled() => Disabled;
    public void DisableHelper()
    {
        Mutate("disable");
        Disabled = true;
    }
    public bool StopHelper()
    {
        if (!Running) return true;
        Mutate("stop");
        if (!StopHangs) Running = false;
        return !Running;
    }
    public void KillLegacyProcesses()
    {
        Mutate("kill");
        Running = false;
    }
    public void DeleteHelper()
    {
        Check.True(Disabled && !Running, "qayd faqat o'chirilgan va to'xtatilgan xizmatdan olinadi");
        Mutate("delete");
        Registered = false;
    }
    public IReadOnlyList<(string Name, Action Run)> Cleanup() =>
    [
        ("siyosat", () => Mutate("siyosat")),
        ("yiqiladigan qadam", () => throw new IOException("D: yo'q")),
    ];
    public void RemoveLegacy()
    {
        if (FileFailures-- > 0) throw new IOException("fayl band");
        Mutate("fayllar");
        Electron = false;
    }
}

internal static class CutoverChecks
{
    public static async Task RunAsync()
    {
        await Order();
        await Refusals();
        await PowerCuts();
        await Service();
        Marker();
    }

    // G to'lqini hisoboti: noma'lum javob hech qachon "toza" deb yuborilmaydi.
    private static void Marker()
    {
        Check.Eq(Cutover.LegacyMarker(new FakeCutover { Electron = false }), "legacy:found", "Go helper qaydi bor: legacy:found");
        Check.Eq(Cutover.LegacyMarker(new FakeCutover { Registered = false }), "legacy:found", "Electron qoldig'i bor: legacy:found");
        Check.Eq(Cutover.LegacyMarker(new FakeCutover { Registered = false, Electron = false }), "legacy:none", "hech narsa qolmagan: legacy:none");
        Check.True(Cutover.LegacyMarker(new FakeCutover { Registered = null, Electron = false }) == null
            && Cutover.LegacyMarker(new FakeCutover { Registered = false, LeftoversFail = true }) == null, "SCM yoki reyestr o'qilmadi: belgi yo'q");
    }

    private static async Task<CutoverState> Drive(Cutover cutover, FakeClock clock, int steps)
    {
        var state = CutoverState.Waiting;
        for (var i = 0; i < steps && state != CutoverState.Done; i++)
        {
            state = await cutover.StepAsync();
            clock.Advance(5_000);
        }
        return state;
    }

    private static async Task Order()
    {
        var (host, clock, log) = (new FakeCutover { Busy = true }, new FakeClock(), new List<string>());
        var cutover = new Cutover(host, clock, log.Add);
        for (var i = 0; i < 100; i++)
        {
            Check.True(await cutover.StepAsync() == CutoverState.Waiting && host.Calls.Count == 0 || i < 0, "msiexec ishlayotganda hech narsaga tegilmaydi");
            clock.Advance(5_000);
            if (i == 2) break;
        }
        host.Busy = false;
        for (var t = 0; t < 30_000; t += 5_000)
        {
            await cutover.StepAsync();
            clock.Advance(5_000);
        }
        Check.Eq(host.Calls.Count, 0, "msiexec tugagach 30 s kutiladi (Go natijasini yozsin)");
        Check.Eq(await Drive(cutover, clock, 5), CutoverState.Done, "o'tish tugadi");
        Check.Eq(string.Join(' ', host.Calls), "probe disable stop kill delete siyosat fayllar", "tartib: tekshiruv, disabled, to'xtatish, jarayonlar, qayd, qoldiqlar");
        Check.True(log.Any(l => l.Contains("D: yo'q")), "yiqilgan tozalash qadami qolganlarini to'xtatmaydi va yoziladi");
        host.Calls.Clear();
        Check.Eq(await new Cutover(host, clock, log.Add).StepAsync(), CutoverState.Done, "toza kompyuter: darhol Done");
        Check.Eq(host.Calls.Count, 0, "toza kompyuterda hech narsa qilinmaydi");

        // Fayl band: o'tish tugamagan hisoblanadi, keyingi urinishda faqat fayllar (siyosat qaytarish qayta yurmaydi).
        host = new FakeCutover { FileFailures = int.MaxValue };
        log.Clear();
        cutover = new Cutover(host, clock, log.Add);
        await Drive(cutover, clock, 20);
        // Blocked: o'tish tugamagan (yana chaqiriladi), lekin Waiting emas — .NET boshqaruvni boshlaydi.
        Check.Eq(await cutover.StepAsync(), CutoverState.Blocked, "fayl o'chmasa o'tish tugagan hisoblanmaydi va .NET to'silmaydi");
        Check.True(host.Electron && host.Calls.Count(c => c == "siyosat") == 1, "fayllar hali joyida");
        host.FileFailures = 0;
        Check.Eq(await Drive(cutover, clock, 5), CutoverState.Done, "keyingi urinishda fayllar o'chadi");
        Check.True(!host.Electron && host.Calls.Count(c => c == "siyosat") == 1 && log.Count(l => l.Contains("fayl band")) == 1,
            "siyosat qaytarish bir marta, band fayl bir marta yoziladi");

        host = new FakeCutover { StopHangs = true };
        cutover = new Cutover(host, clock, log.Add);
        await Drive(cutover, clock, 20);
        Check.True(!host.Calls.Contains("kill") && !host.Calls.Contains("delete"), "90 s gacha jarayon o'ldirilmaydi");
        Check.Eq(await Drive(cutover, clock, 10), CutoverState.Done, "osilgan xizmat jarayoni 90 s dan keyin tugatiladi");
    }

    private static async Task Refusals()
    {
        var clock = new FakeClock();
        foreach (var (name, host) in new[]
        {
            ("helper kaliti yoki device.json yo'q", new FakeCutover { Identity = false }),
            ("companion profili buzilgan yoki ishonchsiz", new FakeCutover { Profile = false }),
            ("sog'lom hub javobi yo'q", new FakeCutover { Reachable = false }),
        })
        {
            var log = new List<string>();
            var state = await Drive(new Cutover(host, clock, log.Add), clock, 30);
            Check.True(state == CutoverState.Blocked && host.Running && !host.Disabled && host.Registered == true && host.Calls.All(c => c == "probe") && host.Electron,
                $"{name}: Go helper va Electron o'z joyida");
            Check.Eq(log.Count, 1, $"{name}: sabab bir marta yoziladi");
        }
        var electron = new FakeCutover { Registered = false, Identity = false };
        Check.Eq(await new Cutover(electron, clock, _ => { }).StepAsync(), CutoverState.Done, "faqat Electron (helper shaxsi yo'q): kutiladigan narsa yo'q");
        Check.True(electron.Calls.Count == 0 && electron.Electron, "faqat Electron: tegilmaydi");

        // Faqat Electron, lekin helper shaxsi bor: yangi agent ishga tusha olmaydigan profil bilan u ham olib tashlanmaydi.
        var broken = new FakeCutover { Registered = false, Profile = false };
        Check.True(await Drive(new Cutover(broken, clock, _ => { }), clock, 30) == CutoverState.Blocked && broken.Calls.Count == 0 && broken.Electron,
            "buzilgan profil: Electron o'z joyida");
        broken.Profile = true;
        Check.Eq(await Drive(new Cutover(broken, clock, _ => { }), clock, 5), CutoverState.Done, "profil tuzatilgach o'tish yakunlanadi");

        var unknown = new FakeCutover { Registered = null };
        Check.Eq(await new Cutover(unknown, clock, _ => { }).StepAsync(), CutoverState.Waiting, "SCM javobi noma'lum: kutiladi");
        Check.Eq(unknown.Calls.Count, 0, "noma'lum javobda hech narsa qilinmaydi");

        // Oldingi urinish disabled qilib qulagan: hub uzilgan bo'lsa ham davom etadi (Go endi boshqarmaydi).
        var half = new FakeCutover { Disabled = true, Running = false, Reachable = false };
        Check.Eq(await Drive(new Cutover(half, clock, _ => { }), clock, 15), CutoverState.Done, "disabled qolgan Go helper: hubsiz ham yakunlanadi");
    }

    private static async Task PowerCuts()
    {
        var clean = new FakeCutover();
        var clock = new FakeClock();
        await Drive(new Cutover(clean, clock, _ => { }), clock, 20);
        var mutations = clean.Calls.Count(c => c != "probe");
        for (var cut = 1; cut <= mutations; cut++)
        {
            var host = new FakeCutover { FailAt = cut };
            // Uzilgan qadam: xizmat qayta ishga tushadi (yangi `Cutover`), holat faqat SCM va diskdan.
            var first = new Cutover(host, clock, _ => { });
            for (var i = 0; i < 20 && host.Calls.Count(c => c != "probe") < cut - 1; i++)
            {
                await first.StepAsync();
                clock.Advance(5_000);
            }
            await first.StepAsync();
            var state = await Drive(new Cutover(host, clock, _ => { }), clock, 20);
            // Tozalash qadamlari alohida: uzilgan qadam keyingisini to'xtatmaydi, fayllar qolsa qayta boriladi.
            if (host.Electron) state = await Drive(new Cutover(host, clock, _ => { }), clock, 20);
            Check.True(state == CutoverState.Done && host.Registered == false && !host.Electron, $"{cut}-amalda elektr uzilsa ham qayta boshlab yakunlanadi");
        }
    }

    // Brief: NetSchoolHelper `Running` bo'lsa hech bir komponent ishga tushmaydi; disabled, to'xtatilgan va o'chirilgandan
    // keyin ishga tushadi. Go jurnalidagi qoldiq siyosat tiklanadi.
    private static async Task Service()
    {
        using var rig = new GuardChecks.Rig();
        var host = new FakeCutover();
        var legacy = new CutoverLegacy(host);
        var sessions = new FakeHost();
        var web = new FakeWebPipe();
        var agents = 0;
        rig.Registry.Values[($@"HKU\{GuardChecks.Student.UserSid}", @"Software\Microsoft\Windows\CurrentVersion\Policies\System", "DisableTaskMgr")] = 1;
        // Go helper yozgan jurnal: qulflangan holda o'chirilgan.
        File.WriteAllText(Path.Combine(rig.Dir, "policy-journal.json"),
            $$"""[{"root":"HKU\\{{GuardChecks.Student.UserSid}}","key":"Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System","name":"DisableTaskMgr","previous":null,"sid":"{{GuardChecks.Student.UserSid}}"}]""");
        var service = new StudentService(legacy, sessions, _ =>
        {
            agents++;
            return null;
        }, rig.Clock, helper: rig.Host, web: web, cutover: new Cutover(host, rig.Clock, _ => { }));
        async Task Tick(int count)
        {
            for (var i = 0; i < count; i++)
            {
                await service.TickAsync();
                rig.Clock.Advance(500);
                await Task.Delay(1);
            }
        }
        var dirty = false;
        for (var i = 0; i < 2_000 && host.Electron; i++)
        {
            await Tick(1);
            if (host.Electron) dirty |= rig.Host.Active || agents > 0 || sessions.Launches > 0 || sessions.Opens > 0 || web.Last != null || rig.PolicyHub.Fetches > 0;
        }
        Check.True(!dirty, "o'tish tugamaguncha (qayd va qoldiqlar) agent, UI, bloklash, web quvuri va hub so'rovi yo'q");
        Check.True(host.Registered == false && host.Disabled && !host.Running, "Go helper disabled, to'xtatildi va o'chirildi");
        // 10 s: UI watchdog muddatidan (15 s) qisqa, aks holda ulanmagan soxta UI qayta ochiladi.
        await Tick(20);
        Check.True(rig.Host.Active && agents > 0 && sessions.Launches == 1, "shundan keyin agent, UI va bloklash ishga tushadi");
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "Go jurnalidagi qoldiq siyosat tiklandi");
        await service.ShutdownAsync();
    }

    // Wine/Windows: haqiqiy SCM, mutex, jarayon va fayl ACL API'lari. Xizmat nomi sinovniki, kataloglar vaqtinchalik.
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        Scm();
        Installer();
        Rules();
        Tighten();
        Profiles();
        // Tozalash HKLM Run, brauzer manifesti va foydalanuvchi hive'lariga yozadi: faqat bir martalik Wine prefiksida.
        if (PipeChecks.IsWine) Cleanup();
        await Task.CompletedTask;
    }

    [SupportedOSPlatform("windows")]
    private static CutoverHost Host(string service, string data, string legacy) => new(service, data, legacy, new FakeClock(), Console.WriteLine);

    // Sinov xizmati SCM API bilan (Wine'ning `sc.exe create` i hech narsa yaratmay 0 qaytaradi). Ishga tushirilmaydi.
    [SupportedOSPlatform("windows")]
    private static void CreateService(string name)
    {
        var manager = OpenSCManagerW(null, null, 0x0002 /* SC_MANAGER_CREATE_SERVICE */);
        Check.True(manager != 0, "SCM ochildi");
        var service = CreateServiceW(manager, name, name, 0x000f_01ff, 0x10 /* OWN_PROCESS */, 2 /* AUTO */, 1, @"C:\windows\system32\cmd.exe",
            null, 0, null, null, null);
        Check.True(service != 0, "sinov xizmati yaratildi");
        CloseServiceHandle(service);
        CloseServiceHandle(manager);
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern nint OpenSCManagerW(string? machine, string? database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern nint CreateServiceW(nint manager, string name, string display, uint access, uint type, uint start, uint error, string path,
        string? group, nint tag, string? dependencies, string? account, string? password);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(nint handle);

    // P/Invoke qilingan SCM qadamlari: disabled, to'xtatish, qaydni olib tashlash.
    [SupportedOSPlatform("windows")]
    private static void Scm()
    {
        const string name = "NetSchoolCheckHelper";
        var host = Host(name, Path.GetTempPath(), Path.Combine(Path.GetTempPath(), "netschool-yoq"));
        Check.True(host.HelperRegistered() == false, "qayd yo'q");
        CreateService(name);
        try
        {
            Check.True(host.HelperRegistered() == true && !host.HelperDisabled(), "sinov xizmati qayd etildi (auto)");
            host.DisableHelper();
            host.DisableHelper();
            Check.True(host.HelperDisabled(), "disabled: qayta chaqirish ham xavfsiz");
            Check.True(host.StopHelper(), "ishlamayotgan xizmat: to'xtagan");
            host.DeleteHelper();
            for (var i = 0; i < 40 && host.HelperRegistered() != false; i++) Thread.Sleep(250);
            Check.True(host.HelperRegistered() == false, "qayd SCM'dan olib tashlandi");
        }
        finally
        {
            if (host.HelperRegistered() == true) host.DeleteHelper();
        }
    }

    [SupportedOSPlatform("windows")]
    private static void Installer()
    {
        var host = Host("NetSchoolCheckYoq", Path.GetTempPath(), Path.Combine(Path.GetTempPath(), "netschool-yoq"));
        Check.True(!host.InstallerBusy(), "o'rnatish yo'q: band emas");
        using var held = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        var holder = new Thread(() =>
        {
            using var mutex = new Mutex(false, @"Global\_MSIExecute");
            mutex.WaitOne();
            held.Set();
            release.Wait();
            mutex.ReleaseMutex();
        });
        holder.Start();
        held.Wait();
        Check.True(host.InstallerBusy(), "`_MSIExecute` egallangan: band");
        release.Set();
        holder.Join();
        Check.True(!host.InstallerBusy(), "qo'yib yuborilgach band emas");

        // `%ProgramFiles%\NetSchool` o'rnidagi vaqtinchalik katalogdan ishlayotgan jarayon tugatiladi.
        var legacy = Directory.CreateTempSubdirectory("netschool-legacy-").FullName;
        var exe = Path.Combine(legacy, "netschool-check.exe");
        File.Copy(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe"), exe);
        using var running = Process.Start(new ProcessStartInfo(exe, "/c ping -n 60 127.0.0.1") { CreateNoWindow = true })!;
        try
        {
            Host("NetSchoolCheckYoq", Path.GetTempPath(), legacy).KillLegacyProcesses();
            Check.True(running.WaitForExit(10_000), "eski katalogdagi jarayon tugatildi");
        }
        finally
        {
            if (!running.HasExited) running.Kill(true);
            for (var i = 0; i < 20; i++)
                try
                {
                    Directory.Delete(legacy, true);
                    break;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(250); }
        }
    }

    private static readonly string[] ProfileFiles = ["device.json", "device.key", "hub-ca.pem"];

    [SupportedOSPlatform("windows")]
    private static string Profile(string sddl)
    {
        var dir = Path.Combine(Directory.CreateTempSubdirectory("netschool-tighten-").FullName, "companion");
        Directory.CreateDirectory(dir);
        foreach (var name in ProfileFiles) File.WriteAllText(Path.Combine(dir, name), "sinov " + name);
        var security = new DirectorySecurity();
        security.SetSecurityDescriptorSddlForm(sddl);
        new DirectoryInfo(dir).SetAccessControl(security);
        return dir;
    }

    [SupportedOSPlatform("windows")]
    private static string Sddl(string path) => (Directory.Exists(path) ? (FileSystemSecurity)new DirectoryInfo(path).GetAccessControl()
        : new FileInfo(path).GetAccessControl()).GetSecurityDescriptorSddlForm(AccessControlSections.Access | AccessControlSections.Owner);

    private static bool Unchanged(string dir) => ProfileFiles.All(n => File.ReadAllText(Path.Combine(dir, n)) == "sinov " + n);

    // Qaysi egasi/DACL "o'quvchi faqat o'qiydi" deb olinadi: haqiqiy deskriptorlar (Go `fsacl` Readable, meros olgan, Private,
    // ProgramData standarti va boshqalar).
    [SupportedOSPlatform("windows")]
    private static void Rules()
    {
        foreach (var (name, sddl, expected) in new[]
        {
            ("Go Readable katalog", DataDir.ReadableDir, true),
            ("Go Readable fayl", "O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)", true),
            ("himoyalangan ota ostida meros olgan", "O:BAD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;0x1200a9;;;BU)", true),
            ("Private", DataDir.PrivateDir, true),
            ("generic o'qish", "O:SYD:P(A;;FA;;;SY)(A;;GRGX;;;BU)", true),
            ("o'quvchiga to'liq", "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BU)", false),
            ("ProgramData standarti: Users fayl yarata oladi", "O:BAD:AI(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;BU)(A;CIID;0x100116;;;BU)", false),
            ("CREATOR OWNER merosi", "O:BAD:P(A;OICI;FA;;;SY)(A;OICIIO;GA;;;CO)", false),
            ("Everyone yozadi", "O:BAD:P(A;;FA;;;SY)(A;;GW;;;WD)", false),
            ("DACL o'zgartirish", "O:BAD:P(A;;FA;;;SY)(A;;0x40000;;;BU)", false),
            ("egasi o'quvchi", "O:S-1-5-21-1-2-3-1001D:P(A;;FA;;;SY)(A;;0x1200a9;;;BU)", false),
        })
            Check.Eq(DataDir.ReadOnlyForUsers(new RawSecurityDescriptor(sddl)), expected, $"profil qoidasi: {name}");
        var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        Check.True(!DataDir.ReadOnlyForUsers(new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent, administrators, administrators, null, null)),
            "profil qoidasi: DACL yo'q (hammaga hammasi)");
    }

    // Brief: profil fayllarining baytlari o'zgarmaydi, ko'p nomli fayl yoki havola bo'lsa hech narsa o'zgartirilmaydi.
    // Wine fayl egasi/DACL'ni saqlamaydi: natijaviy Private DACL fizik Windows'da. Qoida o'rniga `true` beriladi.
    [SupportedOSPlatform("windows")]
    private static void Tighten()
    {
        var made = new List<string>();
        string New()
        {
            var dir = Profile(DataDir.ReadableDir);
            made.Add(Path.GetDirectoryName(dir)!);
            return dir;
        }
        try
        {
            var readable = New();
            var real = DataDir.TightenInPlace(readable);
            Check.True(Unchanged(readable), "profil baytlari o'zgarmadi");
            if (real)
            {
                Check.True(!Sddl(readable).Contains(";;;BU)") && ProfileFiles.All(n => !Sddl(Path.Combine(readable, n)).Contains(";;;BU)")) &&
                           DataDir.IsTrusted(readable), "katalog va fayllar Private va ishonchli");
                Check.True(DataDir.TightenInPlace(readable), "takror chaqirish xavfsiz");
                var writable = Profile("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)");
                made.Add(Path.GetDirectoryName(writable)!);
                Check.True(!DataDir.TightenInPlace(writable) && Sddl(writable).Contains(";;;BU)") && Unchanged(writable),
                    "o'quvchi yoza oladigan profil o'zgartirilmaydi");
            }
            else if (PipeChecks.IsWine) Console.WriteLine("SKIP TightenInPlace natijaviy DACL: Wine fayl egasi/DACL'ni saqlamaydi (Fizik Windows)");
            else Check.True(false, "Readable profil Private'ga o'tmadi");

            var plain = New();
            Check.True(DataDir.TightenInPlace(plain, _ => true) && Unchanged(plain), "qoida o'tsa hamma dastakka yoziladi, baytlar o'zgarmaydi");
            var linked = New();
            Check.True(CreateHardLinkW(Path.Combine(Path.GetDirectoryName(linked)!, "boshqa"), Path.Combine(linked, "device.key"), 0), "hard link yaratildi");
            Check.True(!DataDir.TightenInPlace(linked, _ => true), "ko'p nomli fayl: false");
            Check.True(!DataDir.TightenInPlace(Path.Combine(Path.GetTempPath(), "netschool-yoq-" + Guid.NewGuid()), _ => true), "yo'q katalog: false");
        }
        finally
        {
            foreach (var dir in made)
                try { Directory.Delete(dir, true); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    // O'tishdan oldingi tekshiruv (`CreateAgent` bilan bir xil natija, hech narsa yozilmaydi). Profil yo'q bo'lsa to'smaydi.
    [SupportedOSPlatform("windows")]
    private static void Profiles()
    {
        var companion = Profile(DataDir.ReadableDir);
        try
        {
            bool Usable(Func<RawSecurityDescriptor?, bool> readOnly) => CutoverHost.ProfileUsable(companion, _ => { }, readOnly);
            Check.True(CutoverHost.ProfileUsable(companion + "-yoq", _ => { }), "katalog yo'q: ro'yxatdan o'tilmagan, to'smaydi");
            File.Delete(Path.Combine(companion, "device.json"));
            Check.True(Usable(_ => true), "device.json yo'q: ro'yxatdan o'tilmagan, to'smaydi");

            var (key, publicKey) = DeviceKey.Generate();
            File.WriteAllText(Path.Combine(companion, "device.json"), $$"""{"hubOrigin":"https://hub.test","deviceId":"{{Guid.NewGuid()}}","siteId":"{{Guid.NewGuid()}}","publicKey":"{{publicKey}}","enrolledAt":"2026-01-01T00:00:00Z"}""");
            File.WriteAllText(Path.Combine(companion, "device.key"), key.ToPem());
            File.Delete(Path.Combine(companion, "hub-ca.pem"));
            var before = Sddl(companion);
            Check.True(Usable(_ => true) && Sddl(companion) == before, "butun profil: yaroqli, ACL o'zgarmaydi");
            if (!DataDir.IsTrusted(companion)) Check.True(!Usable(_ => false), "ishonchsiz katalog: to'sadi");
            else Console.WriteLine("SKIP ishonchsiz profil: katalog allaqachon ishonchli");
            File.WriteAllText(Path.Combine(companion, "device.key"), "buzuq");
            Check.True(!Usable(_ => true), "buzilgan kalit: to'sadi");
        }
        finally
        {
            try { Directory.Delete(Path.GetDirectoryName(companion)!, true); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    // `--tighten-link <katalog>`: `<katalog>\real` profil, `<katalog>\link` va `<katalog>\outer\inner` unga havola
    // (Windows'da `mklink /J`, Wine'da `ln -s`). Havola yoki ichida havola bor katalogga tegilmaydi.
    [SupportedOSPlatform("windows")]
    public static void TightenLink(string root)
    {
        var (real, link, outer) = (Path.Combine(root, "real"), Path.Combine(root, "link"), Path.Combine(root, "outer"));
        Check.True(File.GetAttributes(link).HasFlag(FileAttributes.ReparsePoint) && File.GetAttributes(Path.Combine(outer, "inner")).HasFlag(FileAttributes.ReparsePoint),
            "havolalar reparse point");
        Check.True(!DataDir.TightenInPlace(link, _ => true), "havola qilingan katalogga tegilmaydi");
        Check.True(!DataDir.TightenInPlace(outer, _ => true), "ichida havola bor katalogga tegilmaydi");
        Check.True(DataDir.TightenInPlace(real, _ => true), "havolasiz nishonning o'zi (nazorat)");
        // Yangilanish manbasi ham havola orqali olinmaydi.
        // Standart qoida: faqat tizim hajmi. Boshqa hajmda (Wine: ish katalogi `Z:`) egasi va ACL to'g'ri bo'lsa ham olinmaydi:
        // bunday diskni o'quvchi boshqa kompyuterda "Administrators egaligida" tayyorlab kelishi mumkin.
        var volume = Path.GetPathRoot(Path.GetFullPath(real))!;
        if (!volume.Equals(Path.GetPathRoot(Environment.SystemDirectory), StringComparison.OrdinalIgnoreCase))
        {
            using var foreign = DataDir.OpenTrustedSource(Path.Combine(real, "device.key"), (_, _) => true);
            Check.True(foreign == null, "tizim hajmidan boshqa hajmdagi manba olinmaydi");
        }
        else Console.WriteLine("SKIP boshqa hajm: sinov katalogi tizim hajmida (fizik Windows'da USB bilan)");
        // Havola qoidasi shu hajm tizim hajmi deb olinib sinaladi.
        bool Source(string path)
        {
            using var stream = DataDir.OpenTrustedSource(path, (_, _) => true, volume);
            return stream != null;
        }
        Check.True(!Source(Path.Combine(link, "device.key")) && !Source(Path.Combine(outer, "inner", "device.key")), "havola orqali manba olinmaydi");
        Check.True(Source(Path.Combine(real, "device.key")), "havolasiz manba (nazorat)");
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateHardLinkW(string name, string existing, nint security);

    // Go helper ketgach haqiqiy tozalash ro'yxati: autostart, eski fayllar va shaxs fayllari.
    [SupportedOSPlatform("windows")]
    private static void Cleanup()
    {
        var data = Directory.CreateTempSubdirectory("netschool-data-").FullName;
        var legacy = Path.Combine(Directory.CreateTempSubdirectory("netschool-pf-").FullName, "NetSchool");
        try
        {
            Directory.CreateDirectory(Path.Combine(legacy, "companion"));
            File.WriteAllText(Path.Combine(legacy, "companion", "NetSchool Companion.exe"), "electron");
            var helper = Directory.CreateDirectory(Path.Combine(data, "helper")).FullName;
            foreach (var name in new[] { "helper.key", "device.json", "hub-ca.pem", "baseline.json" }) File.WriteAllText(Path.Combine(helper, name), "sinov " + name);
            var run = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
            using (var key = Registry.LocalMachine.CreateSubKey(run)) key.SetValue("NetSchool Companion", "x");
            var host = Host("NetSchoolCheckYoq", data, legacy);
            Check.True(host.Leftovers(), "Electron autostart va fayllar: qoldiq bor");
            // Shaxs tekshiruvi Go helper hali ishlayotganda yuradi: katalog ishonchsiz bo'lsa ham (Wine'da har doim) tegilmaydi.
            File.WriteAllText(Path.Combine(helper, "device.json"), "buzuq");
            Check.True(!host.HasIdentity() && Directory.GetDirectories(data).SequenceEqual([helper]) && File.ReadAllText(Path.Combine(helper, "helper.key")) == "sinov helper.key",
                "shaxs tekshiruvi helper katalogini o'zgartirmaydi va chetga olmaydi");
            File.WriteAllText(Path.Combine(helper, "device.json"), "sinov device.json");
            var failed = new List<string>();
            foreach (var (name, step) in host.Cleanup())
                try { step(); }
                catch (Exception e) { failed.Add($"{name}: {e.Message}"); }
            Check.Eq(string.Join("; ", failed), "", "hamma tozalash qadami o'tdi");
            host.RemoveLegacy();
            host.RemoveLegacy();
            Check.True(!host.Leftovers() && !Directory.Exists(legacy), "autostart va Go/Electron fayllari yo'q");
            Check.True(new[] { "helper.key", "device.json", "hub-ca.pem", "baseline.json" }.All(n => File.ReadAllText(Path.Combine(helper, n)) == "sinov " + n),
                "helper shaxs fayllari va keshi baytma-bayt joyida");
        }
        finally
        {
            Directory.Delete(data, true);
            Directory.Delete(Path.GetDirectoryName(legacy)!, true);
        }
    }

    // `--probe-msi <msi> <raqam>`: xizmat yangilanishdan oldin o'qiydigan qiymatlar haqiqiy talaba MSI sidan.
    [SupportedOSPlatform("windows")]
    public static void Probe(string msi, long sequence)
    {
        var facts = new UpdateHost(Path.GetTempPath()).Probe(msi);
        Check.Eq(facts, new PackageFacts(SelfUpdate.Family, true, sequence), "MSI oilasi, mashina doirasi va tartib raqami");
    }

    // `LegacyStack` shu soxta kompyuterni ko'radi. Go `install` Run qiymatini o'chirgan va Electron ishlamayapti: qayd
    // o'chishi bilan u "yo'q" deydi, fayllar hali turgan bo'lsa ham.
    private sealed class CutoverLegacy(FakeCutover host) : ILegacyStack
    {
        public bool? Present() => host.Registered == true;
        public bool? HelperRegistered() => host.Registered;
    }
}
