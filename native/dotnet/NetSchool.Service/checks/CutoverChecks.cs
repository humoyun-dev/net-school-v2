using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

// Soxta SCM va disk: Go helper, Electron qoldiqlari va shaxs fayllari. `FailAt`: shuncha o'zgartiruvchi amaldan keyin
// elektr uziladi (amal bajarilmaydi).
internal sealed class FakeCutover : ICutoverHost
{
    public bool? Registered = true;
    public bool Running = true, Disabled, Identity = true, Reachable = true, Busy, Electron = true, StopHangs;
    public readonly List<string> Calls = [];
    public int FailAt = -1;
    private int _mutations;

    private void Mutate(string call)
    {
        if (++_mutations == FailAt) throw new IOException("elektr uzildi");
        Calls.Add(call);
    }

    public bool? HelperRegistered() => Registered;
    public bool Leftovers() => Electron;
    public bool HasIdentity() => Identity;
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
        ("fayllar", () =>
        {
            Mutate("fayllar");
            Electron = false;
        }),
    ];
}

internal static class CutoverChecks
{
    public static async Task RunAsync()
    {
        await Order();
        await Refusals();
        await PowerCuts();
        await Service();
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
            ("hubga TLS bilan yetib bo'lmaydi", new FakeCutover { Reachable = false }),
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
        for (var i = 0; i < 2_000 && host.Registered == true; i++)
        {
            await Tick(1);
            if (host.Registered == true) dirty |= rig.Host.Active || agents > 0 || sessions.Launches > 0 || sessions.Opens > 0 || web.Last != null || rig.PolicyHub.Fetches > 0;
        }
        Check.True(!dirty, "NetSchoolHelper qayd etilgan paytda agent, UI, bloklash, web quvuri va hub so'rovi yo'q");
        Check.True(host.Registered == false && host.Disabled && !host.Running, "Go helper disabled, to'xtatildi va o'chirildi");
        await Tick(40);
        Check.True(rig.Host.Active && agents > 0 && sessions.Launches == 1, "shundan keyin agent, UI va bloklash ishga tushadi");
        Check.True(!rig.Journal && rig.Registry.Values.Count == 0, "Go jurnalidagi qoldiq siyosat tiklandi");
        await service.ShutdownAsync();
    }

    // `LegacyStack` shu soxta kompyuterni ko'radi.
    private sealed class CutoverLegacy(FakeCutover host) : ILegacyStack
    {
        public bool? Present() => host.Registered == true || host.Electron;
        public bool? HelperRegistered() => host.Registered;
    }
}
