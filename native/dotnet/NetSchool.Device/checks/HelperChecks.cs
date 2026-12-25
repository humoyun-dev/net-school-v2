using System.Text;
using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Task 12 (D08): kuchli bloklashning portable qismi. Kutilgan qiymatlar Go helper kodidan (helper-vectors.json va
// fixtures/helper) keladi: sh scripts/migration/helper-vectors.sh.
internal static class HelperChecks
{
    private const string SidA = "S-1-5-21-1-2-3-1001", SidB = "S-1-5-21-1-2-3-1002";
    private static readonly (uint, string) UserA = (2, SidA);

    public static async Task RunAsync()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/helper-vectors.json")));
        Keys(doc.RootElement.GetProperty("keys"));
        Leases(doc.RootElement.GetProperty("lease"));
        LockFiles();
        Journals();
        Statuses(doc.RootElement.GetProperty("status"));
        Outages();
        Facts();
        Guarding();
        CadOffLoop();
        OsInLoop();
        await DutiesInLoop();
        await Hub();
    }

    private static string Temp() => Directory.CreateTempSubdirectory("ns-helper-").FullName;

    private static string Sample(string name) => Check.RepoFile("native/dotnet/NetSchool.Device/checks/fixtures/helper/" + name);

    private static void Keys(JsonElement vectors)
    {
        using var shared = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("packages/contracts/fixtures/key-policy.json")));
        var sequences = 0;
        foreach (var sequence in shared.RootElement.GetProperty("sequences").EnumerateArray())
        {
            var policy = new KeyPolicy();
            var expected = sequence.GetProperty("block").EnumerateArray().Select(b => b.ValueKind == JsonValueKind.Null ? "-" : b.GetBoolean().ToString()).ToList();
            var actual = new List<string>();
            foreach (var e in sequence.GetProperty("events").EnumerateArray())
            {
                if (e.GetProperty("kind").GetString() == "reset")
                {
                    policy.Reset();
                    actual.Add("-");
                    continue;
                }
                actual.Add(policy.Handle(new KeyEvent(e.GetProperty("vk").GetUInt32(), e.GetProperty("flags").GetUInt32(),
                    e.GetProperty("kind").GetString() == "down")).ToString());
            }
            Check.Eq(string.Join(' ', actual), string.Join(' ', expected), $"key-policy.json: {sequence.GetProperty("name").GetString()}");
            sequences++;
        }
        Check.True(sequences >= 5, "key-policy.json vektorlari o'qildi");

        var (random, events, wrong) = (0, 0, 0);
        foreach (var vector in vectors.EnumerateArray())
        {
            var policy = new KeyPolicy();
            var block = vector.GetProperty("block").EnumerateArray().Select(b => b.GetBoolean()).ToArray();
            var i = 0;
            foreach (var e in vector.GetProperty("events").EnumerateArray())
            {
                var got = policy.Handle(new KeyEvent(e.GetProperty("vk").GetUInt32(), e.GetProperty("flags").GetUInt32(), e.GetProperty("down").GetBoolean()));
                if (got != block[i++]) wrong++;
                events++;
            }
            random++;
        }
        Check.True(random == 200 && events == 2400 && wrong == 0, $"Go tugma vektorlari: {random} ketma-ketlik, {events} hodisa, {wrong} farq");
    }

    private static void Leases(JsonElement vectors)
    {
        var scenarios = 0;
        foreach (var scenario in vectors.EnumerateArray())
        {
            var path = Path.Combine(Temp(), "lock.json");
            var clock = new FakeClock { UptimeMs = 3_600_000 };
            var boot = "reg:7";
            var lease = new LockLease(clock, () => boot, new LockFile(path));
            var wrong = new List<string>();
            var step = 0;
            foreach (var s in scenario.GetProperty("steps").EnumerateArray())
            {
                if (s.TryGetProperty("advanceMs", out var advance)) clock.Advance(advance.GetInt64());
                if (s.TryGetProperty("restart", out _))
                {
                    if (s.TryGetProperty("boot", out var next)) boot = next.GetString()!;
                    lease = new LockLease(clock, () => boot, new LockFile(path));
                    lease.Restore();
                }
                if (s.TryGetProperty("apply", out var apply)) lease.Apply(State(apply));
                lease.Tick();
                var (locked, file) = (s.GetProperty("locked").GetBoolean(), s.GetProperty("file").GetString()!);
                var actual = File.Exists(path) ? File.ReadAllText(path) : "";
                if (lease.Locked != locked || actual != file) wrong.Add($"qadam {step}: locked={lease.Locked}/{locked} fayl={actual}/{file}");
                step++;
            }
            Check.Eq(string.Join("; ", wrong), "", $"Go ijara vektori: {scenario.GetProperty("name").GetString()}");
            scenarios++;
        }
        Check.True(scenarios >= 13, "ijara vektorlari to'liq");
    }

    private static HelperLockState State(JsonElement s) => new()
    {
        Locked = s.GetProperty("locked").GetBoolean(),
        Sequence = s.GetProperty("sequence").GetString(),
        LeaseSeconds = s.GetProperty("leaseSeconds").GetInt64(),
    };

    private static void LockFiles()
    {
        foreach (var (name, expected) in new[]
        {
            ("lock.json", new SavedLock("reg:7", 42, 3_720_000)),
            ("lock-no-sequence.json", new SavedLock("t:1800000000", null, 3_720_000)),
        })
        {
            var go = File.ReadAllBytes(Sample(name));
            var path = Path.Combine(Temp(), "lock.json");
            File.WriteAllBytes(path, go);
            var file = new LockFile(path);
            var saved = file.Load();
            Check.Eq(saved, expected, $"Go yozgan {name} o'qiladi");
            File.Delete(path);
            file.Save(saved!);
            Check.True(File.ReadAllBytes(path).SequenceEqual(go), $"{name} aynan Go baytlari bilan qayta yoziladi");
            Check.Eq(Directory.GetFiles(Path.GetDirectoryName(path)!).Length, 1, "vaqtinchalik fayl qolmadi");
        }
        var bad = Path.Combine(Temp(), "lock.json");
        foreach (var text in new[]
        {
            "", "{", "[]", "null", """{"bootId":"","sequence":1,"deadlineUptimeMs":1}""", """{"sequence":1,"deadlineUptimeMs":1}""",
            """{"bootId":"reg:7","sequence":1,"deadlineUptimeMs":-1}""", """{"bootId":"reg:7","sequence":-1,"deadlineUptimeMs":1}""",
            """{"bootId":"reg:7","sequence":1,"deadlineUptimeMs":1,"extra":true}""", """{"bootId":"reg:7","sequence":"1","deadlineUptimeMs":1}""",
            """{"bootId":"reg:7","sequence":1,"deadlineUptimeMs":1}{}""",
        })
        {
            File.WriteAllText(bad, text);
            Check.Throws<InvalidDataException>(() => new LockFile(bad).Load(), $"buzilgan lock.json rad etiladi: {text}");
        }
        // Buzilgan fayl: ochiq holat va fayl o'chadi (o'qib bo'lmaydigan holat PC'ni bloklab qo'ymaydi).
        var clock = new FakeClock();
        var lease = new LockLease(clock, () => "reg:7", new LockFile(bad));
        lease.Restore();
        Check.True(!lease.Locked && !File.Exists(bad) && lease.StoreError != null, "buzilgan lock.json o'chiriladi va xato ko'rinadi");
        // Muddati MaxLease dan uzoq saqlangan holat ham tiklanmaydi.
        new LockFile(bad).Save(new SavedLock("reg:7", 1, clock.UptimeMs + 3_600_001));
        lease.Restore();
        Check.True(!lease.Locked && !File.Exists(bad), "1 soatdan uzoq deadline tiklanmaydi");
        // Saqlash yiqilsa lock baribir qo'llanadi va muddat ishlaydi.
        var nowhere = new LockLease(clock, () => "reg:7", new LockFile(Path.Combine(Temp(), "yo'q", "lock.json")));
        nowhere.Apply(new HelperLockState { Locked = true, Sequence = "1", LeaseSeconds = 120 });
        Check.True(nowhere.Locked && nowhere.StoreError != null, "saqlash xatosi lock'ni bekor qilmaydi");
        clock.Advance(120_000);
        nowhere.Tick();
        Check.True(!nowhere.Locked, "saqlanmagan lock ham muddatida tushadi");
    }

    private static void Journals()
    {
        var go = File.ReadAllBytes(Sample("policy-journal.json"));
        var path = Path.Combine(Temp(), "policy-journal.json");
        File.WriteAllBytes(path, go);
        var reg = new FakeRegistry();
        var journal = new PolicyJournal(reg, path);
        var entries = journal.Load();
        Check.Eq(entries.Count, 6, "Go jurnali o'qildi (6 yozuv)");
        File.Delete(path);
        journal.Save(entries);
        Check.True(File.ReadAllBytes(path).SequenceEqual(go), "policy-journal.json aynan Go baytlari bilan qayta yoziladi");
        Check.True(journal.Pending, "Go jurnali tiklanishi kerak");

        // Xuddi shu boshlang'ich reyestrda Apply Go bilan aynan bir xil jurnal yozadi.
        const string system = @"Software\Microsoft\Windows\CurrentVersion\Policies\System";
        const string machine = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";
        var fresh = new FakeRegistry();
        fresh.Values[$@"HKU\{SidA}\{system}\DisableTaskMgr"] = 0;
        fresh.Values[$@"HKLM\{machine}\HideFastUserSwitching"] = 4294967295;
        var original = fresh.Snapshot();
        var own = Path.Combine(Temp(), "policy-journal.json");
        var applied = new PolicyJournal(fresh, own);
        // Qiymat yozilishidan oldin jurnal diskda bo'ladi.
        fresh.OnWrite = () => Check.True(File.Exists(own), "jurnal qiymatdan oldin yozilgan");
        applied.Apply(SidA);
        fresh.OnWrite = null;
        Check.True(File.ReadAllBytes(own).SequenceEqual(go), "Apply Go jurnali bilan bir xil baytlar yozadi");
        Check.True(fresh.Values.Count == 6 && fresh.Values.Values.All(v => v == 1), "oltita qiymat 1");
        applied.Apply(SidA);
        Check.True(File.ReadAllBytes(own).SequenceEqual(go), "takroriy Apply 'oldingi' qiymatni qayta yozmaydi");
        applied.Restore();
        Check.Eq(fresh.Snapshot(), original, "Restore aynan boshlang'ich holatga qaytaradi");
        Check.True(!File.Exists(own) && !applied.Pending, "to'liq tiklangach jurnal fayli yo'q");

        // Foydalanuvchi almashdi: eski foydalanuvchi qoldig'i tiklanadi, HKLM tegilmaydi.
        applied.Apply(SidA);
        applied.Apply(SidB);
        Check.True(!fresh.Values.Keys.Any(k => k.StartsWith($@"HKU\{SidA}\") && !k.EndsWith("DisableTaskMgr")) &&
                   fresh.Values[$@"HKU\{SidA}\{system}\DisableTaskMgr"] == 0 && fresh.Values[$@"HKLM\{machine}\HideFastUserSwitching"] == 1,
            "eski foydalanuvchi tiklandi, mashina qiymati turibdi");
        Check.Eq(applied.Load().Single(e => e.Root == "HKLM").Previous, 4294967295u, "HKLM 'oldingi' qiymati saqlanib qoldi");
        applied.Restore();
        Check.Eq(fresh.Snapshot(), original, "ikki foydalanuvchidan keyin ham boshlang'ich holat");

        // Eski foydalanuvchi hive'i yuklanmagan: yozuvi qoladi, yangisi baribir bloklanadi.
        applied.Apply(SidA);
        fresh.Fail = key => key.StartsWith($@"HKU\{SidA}\");
        Check.Throws<PolicyException>(() => applied.Apply(SidB), "eski qoldiq tiklanmasa xato");
        Check.Eq(fresh.Values[$@"HKU\{SidB}\{system}\DisableTaskMgr"], 1u, "yangi foydalanuvchi baribir bloklandi");
        Check.Throws<PolicyException>(applied.Restore, "qisman tiklash xato beradi");
        Check.True(applied.Pending && applied.Load().All(e => e.Sid == SidA), "tiklanmagan yozuvlar jurnalda qoladi");
        fresh.Fail = null;
        applied.Restore();
        Check.Eq(fresh.Snapshot(), original, "keyingi urinish tiklashni tugatadi");

        // Oldingi qiymat o'qilmasa hech narsa yozilmaydi.
        fresh.FailReads = true;
        Check.Throws<PolicyException>(() => applied.Apply(SidA), "o'qish yiqilsa Apply xato");
        fresh.FailReads = false;
        Check.True(fresh.Snapshot() == original && !File.Exists(own), "o'qish yiqilganda reyestr va jurnal tegilmaydi");

        foreach (var sid in new[] { "", "S-1", @"S-1-5-21\..\x", "S-1-5-18 " })
            Check.Throws<PolicyException>(() => applied.Apply(sid), $"yaroqsiz SID rad etiladi: '{sid}'");

        // Buzilgan yoki begona qiymatli jurnal: xato, fayl tegilmaydi, "tiklanishi kerak" deb hisoblanadi.
        foreach (var text in new[]
        {
            "", "{}", "[1]", "[null]", """[{"root":"HKLM","key":"SOFTWARE\\Evil","name":"Run","previous":1,"sid":""}]""",
            """[{"root":"HKLM","key":"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System","name":"HideFastUserSwitching","previous":1,"sid":"S-1-5-18"}]""",
            """[{"root":"HKU\\x","key":"a","name":"b","previous":null,"sid":"x"}]""",
            """[{"root":"HKLM","key":"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System","name":"HideFastUserSwitching","previous":1,"sid":"","more":1}]""",
            "[] []",
        })
        {
            File.WriteAllText(own, text);
            Check.Throws<PolicyException>(applied.Restore, $"buzilgan jurnal rad etiladi: {text[..Math.Min(text.Length, 60)]}");
            Check.Throws<PolicyException>(() => applied.Apply(SidA), "buzilgan jurnal bilan Apply ham rad etiladi");
            Check.True(applied.Pending && File.ReadAllText(own) == text && fresh.Snapshot() == original, "buzilgan jurnal va reyestr tegilmadi");
        }
    }

    // Go `Service` orkestri soxta portlar bilan yozgan qadamlar HelperLoop'da aynan takrorlanadi.
    private static void Statuses(JsonElement vectors)
    {
        var scenarios = 0;
        foreach (var scenario in vectors.EnumerateArray())
        {
            var rig = new Rig();
            var wrong = new List<string>();
            var step = 0;
            foreach (var s in scenario.GetProperty("steps").EnumerateArray())
            {
                if (s.TryGetProperty("advanceMs", out var advance)) rig.Clock.Advance(advance.GetInt64());
                if (s.TryGetProperty("boot", out var boot)) rig.Boot = boot.GetString()!;
                bool Flag(string name) => s.TryGetProperty(name, out var v) && v.GetBoolean();
                var hub = s.GetProperty("hub");
                rig.Hub.State = hub.ValueKind == JsonValueKind.Null ? null : State(hub);
                (rig.Hub.ReportFails, rig.Hub.Attempted) = (Flag("reportFails"), false);
                (rig.ApplyFails, rig.RestoreFails) = (Flag("applyFails"), Flag("restoreFails"));
                var user = s.GetProperty("user").GetString()!;
                (rig.NoShell, rig.StartFails, rig.Filter.BlockFails) = (Flag("noShell"), Flag("startFails"), Flag("blockFails"));
                var (applied, restores, sent) = (rig.Policy.Applied.Count, rig.Policy.Restores, rig.Hub.Sent.Count);
                var (starts, ensured) = (rig.Processes.Starts.Count, rig.Ensured.Count);
                if (rig.Loop == null || Flag("restart"))
                {
                    rig.Start();
                    starts = 0;
                }
                rig.Guard.Override = s.TryGetProperty("hook", out var hook) ? hook.GetString() : null;
                if (Flag("stop")) rig.Loop!.Stop();
                else rig.Loop!.Step(user.Length == 0 ? null : (2u, user), Flag("companion"));

                var report = rig.Hub.Sent.Count > sent ? rig.Hub.Sent[^1] : null;
                var actual = Line(rig.Loop!.Locked, rig.Guard.Locked, rig.Policy.Applied.Skip(applied), rig.Policy.Restores - restores,
                    rig.Hub.Attempted, report == null ? null : $"{report.Hook}/{report.Policy}/{report.ProcessGuard}/{report.Cad}/{report.Companion}")
                    + $" starts={rig.Processes.Starts.Count - starts} ensured={rig.Ensured.Count - ensured}";
                var expected = Line(s.GetProperty("locked").GetBoolean(), s.GetProperty("guardOn").GetBoolean(),
                    s.TryGetProperty("applied", out var a) ? a.EnumerateArray().Select(x => x.GetString()!) : [],
                    s.TryGetProperty("restores", out var r) ? r.GetInt32() : 0, Flag("attempted"),
                    s.TryGetProperty("sent", out var v) ? string.Join('/', new[] { "hook", "policy", "processGuard", "cad", "companion" }.Select(k => v.GetProperty(k).GetString())) : null)
                    + $" starts={(s.TryGetProperty("starts", out var st) ? st.GetInt32() : 0)} ensured={(s.TryGetProperty("ensured", out var en) ? en.GetInt32() : 0)}";
                if (actual != expected) wrong.Add($"qadam {step}: olingan [{actual}] kutilgan [{expected}]");
                step++;
            }
            Check.Eq(string.Join("; ", wrong), "", $"Go orkestr vektori ({step} qadam): {scenario.GetProperty("name").GetString()}");
            scenarios++;
        }
        Check.True(scenarios >= 12, "orkestr vektorlari to'liq");

        static string Line(bool locked, bool guard, IEnumerable<string> applied, int restores, bool attempted, string? sent) =>
            $"locked={locked} guard={guard} applied={string.Join(',', applied)} restores={restores} attempted={attempted} sent={sent ?? "-"}";
    }

    // Process guard faqat amaldagi lease va tirik sikl paytida o'ldiradi; explorer guard to'xtagach tiklanadi.
    private static void Guarding()
    {
        var rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Start();
        rig.Loop!.Step(UserA, true);
        var armed = rig.Processes.Armed!;
        Check.True(rig.Processes.State == "active" && armed(), "bloklashda guard yoqiladi va qurollangan");
        rig.Clock.Advance(14_999);
        Check.True(armed(), "sikl 15 s ichida: qurollangan");
        rig.Clock.Advance(1);
        Check.True(!armed(), "sikl 15 s jim: hech narsa o'ldirilmaydi");
        rig.Loop.Step(UserA, true);
        Check.True(armed(), "sikl tirilsa yana qurollanadi");
        // Hub yo'q va sikl ishlab turibdi: lease muddatida (Step kutmasdan ham) qurolsizlanadi.
        rig.Hub.State = null;
        rig.Clock.Advance(110_000);
        rig.Loop.Step(UserA, true);
        Check.True(armed(), "muddatdan oldin qurollangan");
        rig.Clock.Advance(10_000);
        Check.True(!armed(), "lease tugadi: Step bo'lmasa ham qurolsiz");
        rig.Loop.Step(UserA, true);
        Check.True(rig.Processes.State == "off" && !rig.Loop.Locked, "muddat tugab guard to'xtaydi");
        Check.Eq(string.Join(' ', rig.Order), "start stop ensure", "explorer guard to'xtagandan keyin tiklanadi");

        // Go helper'ga topshirish: explorer, filtr va jurnalga tegilmaydi.
        rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Start();
        rig.Loop!.Step(UserA, true);
        rig.Filter.Calls.Clear();
        rig.Loop.Stop(restore: false);
        Check.True(rig.Processes.State == "off" && rig.Filter.Calls.Count == 0 && File.Exists(rig.CadPath) && rig.Ensured.Count == 0,
            "topshirish: guard to'xtaydi, PowerShell yo'q, cad-journal.json qoladi");

        // Xizmat to'xtashi: filtr qaytariladi, explorer tiklanadi.
        rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Start();
        rig.Loop!.Step(UserA, true);
        rig.Loop.Stop();
        Check.True(rig.Processes.State == "off" && rig.Filter.Calls[^1] == "unblock" && !File.Exists(rig.CadPath) && rig.Ensured is [SidA]
            && !rig.Processes.Armed!(), "Stop: guard to'xtaydi, CAD qaytariladi, explorer tiklanadi");
    }

    // PowerShell sekin: sikl uni kutmaydi.
    private static void CadOffLoop()
    {
        var rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Filter.Hang = new TaskCompletionSource();
        rig.Start();
        rig.Loop!.Step(UserA, true);
        Check.True(rig.Filter.Calls is ["available", "block"] && rig.Loop.Locked, "Block fonda davom etyapti");
        rig.Hub.State = null;
        for (var t = 0; t < 120_000; t += 500)
        {
            rig.Clock.Advance(500);
            rig.Loop.Step(UserA, true);
        }
        Check.True(!rig.Loop.Locked && rig.Processes.State == "off" && !rig.Guard.Locked, "osilgan PowerShell lease muddatini kechiktirmaydi");
        Check.True(rig.Filter.Calls is ["available", "block"], "bitta vaqtda bitta PowerShell");
        rig.Filter.Hang.SetResult();
        rig.Filter.Hang = null;
        for (var i = 0; i < 50 && File.Exists(rig.CadPath); i++)
        {
            Thread.Sleep(10);
            rig.Clock.Advance(500);
            rig.Loop.Step(UserA, true);
        }
        Check.True(rig.Filter.Calls is ["available", "block", "unblock"] && !File.Exists(rig.CadPath), "Block tugagach darhol qaytariladi");

        // To'xtash davom etayotgan Block'ni to'xtatadi va filtrni qaytaradi.
        rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Filter.Hang = new TaskCompletionSource();
        rig.Start();
        rig.Loop!.Step(UserA, true);
        var hang = rig.Filter.Hang;
        rig.Filter.OnBlock = null;
        rig.Filter.Hang = null;
        rig.Loop.Stop();
        Check.True(!hang.Task.IsCompleted && rig.Filter.Calls is ["available", "block", "unblock"] && !File.Exists(rig.CadPath),
            "Stop: osilgan Block to'xtatiladi, keyin Unblock");
    }

    // OS cheklovlari siklda: lock-state ishoralari agentga boradi, DirGate'siz ishlamaydi, to'xtashda hech narsa qaytarilmaydi.
    private static void OsInLoop()
    {
        using var os = new OsChecks.PolicyRig();
        var rig = new Rig { DirReady = false, Os = os.Agent };
        HelperLockState State(long org) => new() { Locked = false, Sequence = null, LeaseSeconds = 120, Baseline = new(org, 0) };
        rig.Hub.State = State(1);
        rig.Start();
        void Step(long advance = 0)
        {
            rig.Clock.Advance(advance);
            os.Clock.Advance(advance);
            for (var i = 0; i < 3; i++)
            {
                rig.Loop!.Step((2u, "S-1-5-21-1-2-3-1001"), true);
                Thread.Sleep(20);
            }
        }
        Step();
        Check.True(os.Hub.Fetches == 0 && rig.Loop!.Wallpaper == null, "helper katalogi ishonchsiz: OS siyosati ishlamaydi");
        rig.DirReady = true;
        Step(6_000);
        Check.True(os.Hub.Fetches == 1 && os.Hub.Receipts.Count == 1 && rig.Loop!.Wallpaper is { Lock: true }, "siklda siyosat olinadi, qo'llanadi va receipt ketadi");
        os.Hub.Body = os.Hub.Body.Replace("\"org\":1", "\"org\":2");
        rig.Hub.State = State(2);
        Step(6_000);
        Step(1_000);
        Check.True(os.Hub.Fetches == 2 && os.Hub.Receipts[^1].Contains("\"org\":2"), "lock-state'dagi yangi revision siyosatni darhol qayta oldiradi");
        os.Os.Apps.Calls.Clear();
        os.Os.Wall.Calls.Clear();
        rig.Loop!.Stop();
        Check.True(os.Os.Apps.Calls.Count == 0 && os.Os.Wall.Calls.Count == 0, "to'xtashda OS cheklovlari qaytarilmaydi (Go kabi)");
    }

    private static HelperLockState Locked(string sequence) => new() { Locked = true, Sequence = sequence, LeaseSeconds = 120 };

    private static void Outages()
    {
        // Osilgan hub so'rovi muddatni kechiktirmaydi: javob kelmasa ham lock aynan 120 s da tushadi.
        var rig = new Rig();
        rig.Hub.State = Locked("1");
        rig.Start();
        rig.Loop!.Step(UserA, true);
        Check.True(rig.Loop.Locked && rig.Guard.Locked, "hub lock bergan");
        var hung = new TaskCompletionSource<HelperLockState>();
        rig.Hub.Pending = hung.Task;
        var polls = rig.Hub.Polls;
        for (var t = 0; t < 119_500; t += 500)
        {
            rig.Clock.Advance(500);
            rig.Loop.Step(UserA, true);
        }
        Check.True(rig.Loop.Locked && rig.Hub.Polls == polls + 1, "javobsiz so'rov bittadan ortiq boshlanmaydi, lock muddatigacha turadi");
        rig.Clock.Advance(499);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.Locked, "muddatdan 1 ms oldin ochilmaydi");
        rig.Clock.Advance(1);
        rig.Loop.Step(UserA, true);
        Check.True(!rig.Loop.Locked && !rig.Guard.Locked && rig.Policy.Restores == 1, "osilgan hub'da ham aynan 120 s da ochiladi va tiklanadi");
        // Keyin kelgan javob (hub hozir ham qulflangan deydi) qayta qulflaydi.
        hung.SetResult(Locked("1"));
        rig.Hub.Pending = null;
        rig.Clock.Advance(500);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.Locked && rig.Guard.Locked, "kechikkan javob teng sequence bilan qayta qulflaydi");

        // Konfiguratsiya katalogi tekshirilmaguncha hech narsa o'qilmaydi va yozilmaydi; tekshirilgach bir marta tiklanadi.
        rig = new Rig { DirReady = false };
        new LockFile(rig.LockPath).Save(new SavedLock("reg:7", 5, rig.Clock.UptimeMs + 100_000));
        rig.Policy.Pending = true;
        rig.Start();
        rig.Loop!.Step(UserA, true);
        Check.True(!rig.Loop.Locked && rig.Policy.Restores == 0 && File.Exists(rig.LockPath), "tekshirilmagan katalog: lock.json va jurnal tegilmaydi");
        rig.DirReady = true;
        rig.Clock.Advance(60_000);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.Locked && rig.Guard.Locked, "katalog tekshirilgach saqlangan lock tiklanadi");

        // Tartibli to'xtash: hamma narsa qaytadi, lock.json qoladi (shu boot'da muddat ichida qayta tiklanadi).
        rig.Loop.Stop();
        Check.True(!rig.Guard.Locked && rig.Policy.Restores == 1 && File.Exists(rig.LockPath), "Stop: guard o'chdi, siyosat qaytdi, lock.json qoldi");
    }

    private static void Facts()
    {
        var rig = new Rig();
        rig.Start();
        rig.Loop!.Step(UserA, true);
        Check.Eq(rig.Loop.HardLock, new HardLockFacts(true), "bloklash yo'q va hamma narsa joyida: kuchli bloklashga tayyor");
        // Hub qulfsiz PC'da biror komponent `failed` bo'lmasa `hard` deydi (enforcement.ts).
        Check.True(rig.Hub.Sent[^1] is { Hook: "off", Policy: "off", ProcessGuard: "off", Cad: "off" }, "qulfsiz sog'lom PC: hech bir komponent failed emas");
        Check.Eq(rig.Loop.Enforcement, Enforcement.Soft, "bloklash yo'q: soft");
        rig.Hub.State = Locked("1");
        rig.Clock.Advance(5_000);
        rig.Loop.Step(UserA, true);
        Check.Eq(rig.Loop.Enforcement, Enforcement.Hard, "lock + hook active + siyosat active: hard");
        var report = rig.Hub.Sent[^1];
        Check.True(report is { ProcessGuard: "active", Cad: "blocked", MeshAgent: "running", Features: null, Version: "test" },
            "bloklangan sog'lom PC: process guard active, CAD blocked");
        rig.Processes.Failing = true;
        rig.Clock.Advance(500);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.HardLock is { Enforced: false, Reason: "process_guard_failed" } && rig.Loop.Enforcement == Enforcement.Soft,
            "snapshot yiqildi: process_guard_failed, soft");
        rig.Processes.Failing = false;
        rig.Clock.Advance(500);
        rig.Loop.Step(UserA, true);
        Check.Eq(rig.Loop.Enforcement, Enforcement.Hard, "tiklansa yana hard");
        rig.Guard.Override = "failed";
        rig.Clock.Advance(500);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.HardLock is { Enforced: false, Reason: "hook_failed" } && rig.Loop.Enforcement == Enforcement.Soft, "o'lgan guard: hook_failed, soft");
        Check.Eq(rig.Hub.Sent[^1].Hook, "failed", "holat o'zgarishi darhol yuboriladi");
        rig.Guard.Override = null;
        rig.ApplyFails = true;
        rig.Clock.Advance(10_000);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.HardLock is { Enforced: false, Reason: "policy_failed" }, "siyosat yiqildi: policy_failed");
        rig.RestoreFails = true;
        rig.Hub.State = new HelperLockState { Locked = false, Sequence = "2", LeaseSeconds = 120 };
        rig.Clock.Advance(5_000);
        rig.Loop.Step(UserA, true);
        Check.True(rig.Loop.HardLock is { Enforced: false, Reason: "policy_restore_failed" }, "tiklanmadi: policy_restore_failed");
    }

    // Task 16 vazifalari orkestrda: faqat "Go helper yo'q" aniq bo'lganda; hub ishoralari, status va to'xtash.
    private static async Task DutiesInLoop()
    {
        var hub = new FakeSoftwareHub();
        var accountHub = new FakeAccountHub();
        var sam = new FakeSam([new(SidA, "student", "local", true, false), new(SidB, "teacher", "local", true, false)]);
        var mesh = new FakeMesh();
        var installer = new FakeInstaller();
        var (held, released) = (0, 0);
        var rig = new Rig();
        var journals = Temp();
        var (softwareJournal, accountsJournal) = (Path.Combine(journals, "software-journal.json"), Path.Combine(journals, "accounts-journal.json"));
        rig.Software = () => new SoftwareAgent(hub, installer, () => journals, softwareJournal);
        rig.Accounts = () => new AccountAgent(accountHub, sam, accountsJournal);
        rig.Mesh = mesh;
        var apps = new FakeApps { Files = [new("Word", @"C:\Program Files\Office\winword.exe", "1")] };
        rig.Apps = new AppsAgent(apps, apps, [@"C:\Program Files"], []);
        rig.KeepAwake = () =>
        {
            held++;
            return new Released(() => released++);
        };
        const string action = "0b6c1f3e-5a2d-4c8b-9e1f-2a3b4c5d6e7f";
        var sha = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(hub.Package));
        hub.Action = Encoding.UTF8.GetBytes($$$"""{"action":{"id":"{{{action}}}","type":"install","sha256":"{{{sha}}}","size":{{{hub.Package.Length}}},"publishers":["{{{installer.SignerThumbprint}}}"]}}""");
        accountHub.Action = Encoding.UTF8.GetBytes($$$"""{"action":{"id":"{{{action}}}","type":"demote","accounts":["student"]}}""");
        rig.Hub.State = new HelperLockState
        {
            Locked = false, Sequence = null, LeaseSeconds = 120, AccountAction = action, SoftwareAction = action, MeshAgentOnline = false,
        };
        rig.Start();
        async Task Steps(int count, long ms = 500, bool allowed = true)
        {
            for (var i = 0; i < count; i++)
            {
                rig.Clock.Advance(ms);
                rig.Loop!.Step(UserA, true, allowed);
                await Task.Delay(5);
            }
        }

        await Steps(20, 30_000, allowed: false);
        Check.True(hub.Fetches == 0 && accountHub.Fetches == 0 && mesh.Checks == 0 && mesh.Restarts == 0 && held == 0 && sam.Calls.Count == 0 && !File.Exists(accountsJournal),
            "Go helper holati noma'lum: dasturlar, hisoblar, MeshAgent va uyqu taqiqi yurmaydi");
        Check.True(rig.Hub.Sent[^1] is { Inventory: null }, "inventar ham yig'ilmaydi");
        Check.Eq(apps.Finds, 0, "dasturlar ro'yxati ham yig'ilmaydi");

        await Steps(20);
        Check.True(installer.Runs.Count == 1 && hub.Reports.Count == 1 && accountHub.Reports.Count == 1 && !sam.AdminSids.Contains(SidA), "lock-state ishoralari: dastur va hisob amali");
        Check.True(mesh.Checks == 1 && held == 1 && released == 0, "MeshAgent tekshirildi, uyqu taqiqi ushlab turiladi");
        Check.True(apps.Sent.Count == 1, "dasturlar ro'yxati bir marta yuborildi");
        var report = rig.Hub.Sent[^1];
        Check.True(report.Features is ["software"] && report.Inventory is { Demoted: ["student"] } && report.MeshAgent == "running", "status: features, inventar, MeshAgent");

        var sent = rig.Hub.Sent.Count;
        await Steps(10);
        Check.Eq(rig.Hub.Sent.Count, sent, "o'zgarmagan status (inventar bilan) har qadamda qayta yuborilmaydi");

        mesh.State = "restarted";
        await Steps(24, 15_000);
        Check.True(mesh.Restarts == 1 && mesh.Checks > 10 && rig.Hub.Sent[^1].MeshAgent == "restarted", "4 daqiqa oflayn: MeshAgent bir marta qayta ishga tushirildi");
        mesh.Fail = true;
        rig.Hub.State = null;
        var logged = rig.Log.Count;
        List<string> MeshLines() => rig.Log.Skip(logged).Where(l => l.StartsWith("MeshAgent", StringComparison.Ordinal)).ToList();
        await Steps(40, 60_000);
        Check.True(mesh.Restarts == 1 && rig.Hub.Sent[^1].MeshAgent == "stopped", "hub bilan aloqa yo'q: tegilmaydi; tekshiruv yiqilsa `stopped`");
        Check.True(mesh.Checks > 40 && MeshLines() is [var once] && once.EndsWith("SCM", StringComparison.Ordinal),
            $"takrorlanayotgan MeshAgent xatosi bir marta yoziladi ({MeshLines().Count} qator)");
        mesh.Fail = false;
        await Steps(3, 15_000);
        Check.True(MeshLines() is [_, var cleared] && cleared.EndsWith("bartaraf bo'ldi", StringComparison.Ordinal), "tiklanish ham bir marta yoziladi");

        rig.Loop!.Stop();
        Check.True(released == 1, "to'xtashda uyqu taqiqi bekor");

        // Go'ga topshirish: tugagan amal ham jurnalga yozilmaydi.
        rig = new Rig();
        var handOver = Path.Combine(Temp(), "software-journal.json");
        var agent = new SoftwareAgent(hub, installer, () => Path.GetDirectoryName(handOver)!, handOver);
        rig.Software = () => agent;
        rig.Hub.State = new HelperLockState { Locked = false, Sequence = null, LeaseSeconds = 120, SoftwareAction = action };
        rig.Start();
        rig.Loop!.Step(UserA, true);
        rig.Loop.Step(UserA, true);
        for (var i = 0; i < 500 && agent.Running is not { IsCompleted: true }; i++)
        {
            if (agent.Running == null) rig.Loop.Step(UserA, true);
            await Task.Delay(2);
        }
        rig.Loop.Stop(restore: false);
        Check.True(agent.Running is { IsCompletedSuccessfully: true } && !File.Exists(handOver), "Go'ga topshirishda jurnalga tegilmaydi");

        // Buzilgan dastur jurnali: amallar to'xtaydi va `software` e'lon qilinmaydi (aks holda target'lar javobsiz kutardi).
        rig = new Rig();
        var broken = Path.Combine(Temp(), "software-journal.json");
        File.WriteAllText(broken, "{buzuq");
        string? legacy = null;
        rig.Legacy = () => legacy;
        var (fetches, runs) = (hub.Fetches, installer.Runs.Count);
        rig.Software = () => new SoftwareAgent(hub, installer, () => Path.GetDirectoryName(broken)!, broken);
        rig.Hub.State = new HelperLockState { Locked = false, Sequence = null, LeaseSeconds = 120, SoftwareAction = action };
        rig.Start();
        await Steps(10, 30_000);
        Check.True(rig.Hub.Sent[^1].Features == null && hub.Fetches == fetches && installer.Runs.Count == runs, "buzilgan jurnal: features'da `software` yo'q");
        legacy = "legacy:found";
        await Steps(3, 30_000);
        Check.True(rig.Hub.Sent[^1].Features is ["legacy:found"], "eski stek belgisi dastur jurnalisiz ham boradi");
        legacy = null;
        await Steps(3, 30_000);
        Check.True(rig.Hub.Sent[^1].Features == null, "holat noma'lum bo'lsa belgi yuborilmaydi");
        File.Delete(broken);
        await Steps(3, 30_000);
        Check.True(rig.Hub.Sent[^1].Features is ["software"], "jurnal ochilgach `software` qayta e'lon qilinadi");
        legacy = "legacy:none";
        await Steps(3, 30_000);
        Check.True(rig.Hub.Sent[^1].Features is ["software", "legacy:none"], "eski stek qolmagani `software` bilan birga e'lon qilinadi");
    }

    private sealed class Released(Action release) : IDisposable
    {
        public void Dispose() => release();
    }

    private sealed class FakeMesh : IMeshService
    {
        public string State = "running";
        public bool Fail;
        public int Checks, Restarts;

        public Task<string> CheckAsync()
        {
            Checks++;
            return Fail ? Task.FromException<string>(new IOException("SCM")) : Task.FromResult(State);
        }

        public Task RestartAsync()
        {
            Restarts++;
            return Task.CompletedTask;
        }
    }

    private static async Task Hub()
    {
        var ca = TestCa.Create("helper-test");
        var key = "-----BEGIN PRIVATE KEY-----\n" + Convert.ToBase64String(Ed25519Seed()) + "\n-----END PRIVATE KEY-----\n";
        var reply = """{"locked":true,"sequence":"9","leaseSeconds":120,"baseline":null,"meshAgentOnline":null}""";
        var status = 200;
        await using var server = new TestHub(ca.Issue("localhost"), r => r.Method == "PUT"
            ? new TestReply(status == 200 ? 204 : status, [])
            : TestReply.Json(status, reply));
        var dir = Temp();
        var clock = new FakeClock();
        var trusted = true;
        using var hub = new HelperHub(dir, () => trusted, clock);
        await Check.ThrowsAsync<InvalidOperationException>(() => hub.LockStateAsync(), "konfiguratsiya yo'q: so'rov yuborilmaydi");
        var device = Guid.Parse("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
        File.WriteAllText(Path.Combine(dir, "device.json"), $$"""{"hubOrigin":"{{server.Origin.GetLeftPart(UriPartial.Authority)}}","deviceId":"{{device}}","siteId":"ortiqcha"}""");
        File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), ca.Pem);
        File.WriteAllText(Path.Combine(dir, "helper.key"), key);
        await Check.ThrowsAsync<InvalidOperationException>(() => hub.LockStateAsync(), "30 s ichida qayta yuklanmaydi");
        clock.Advance(30_000);
        trusted = false;
        await Check.ThrowsAsync<InvalidOperationException>(() => hub.LockStateAsync(), "ishonchsiz katalogdan kalit o'qilmaydi");
        trusted = true;
        clock.Advance(30_000);
        var state = await hub.LockStateAsync();
        Check.True(state is { Locked: true, Sequence: "9", LeaseSeconds: 120 }, "lock-state o'qildi (ortiqcha maydonlar tushirildi)");
        var seen = server.Requests.Last();
        Check.True(seen is { Method: "GET", Path: "/api/v1/device/helper/lock-state" } && seen.Headers["x-ns-signer"] == "helper" &&
                   seen.Headers["x-ns-device-id"] == device.ToString() && seen.Headers.ContainsKey("x-ns-signature"), "so'rov helper kaliti bilan imzolangan");
        await hub.ReportAsync(new HelperStatus
        {
            Version = "1", Hook = "off", Policy = "off", ProcessGuard = "failed", Cad = "failed", Companion = "no_session", MeshAgent = "running",
        });
        Check.Eq(Encoding.UTF8.GetString(server.Requests.Last().Body),
            """{"version":"1","hook":"off","policy":"off","processGuard":"failed","cad":"failed","companion":"no_session","meshAgent":"running","ip":"127.0.0.1"}""",
            "status tanasi contracts shakliga mos, IP bilan");
        using (var restarted = new HelperHub(dir, () => true, new FakeClock()))
        {
            await restarted.ReportAsync(new HelperStatus
            {
                Version = "1", Hook = "off", Policy = "off", ProcessGuard = "off", Cad = "off", Companion = "no_session", MeshAgent = "running",
            });
            Check.True(Encoding.UTF8.GetString(server.Requests.Last().Body).Contains("\"ip\":\"127.0.0.1\""), "xizmat endi ochilgan: birinchi hisobotdan keyin ham IP bor");
        }
        foreach (var lease in new[] { "0", "-1" })
        {
            reply = $$"""{"locked":true,"sequence":"9","leaseSeconds":{{lease}}}""";
            await Check.ThrowsAsync<HubException>(() => hub.LockStateAsync(), $"leaseSeconds={lease} rad etiladi");
        }
        foreach (var bad in new[] { """{"sequence":"9","leaseSeconds":120}""", """{"locked":true,"leaseSeconds":120}""", """{"locked":true,"sequence":null}""" })
        {
            reply = bad;
            await Check.ThrowsAsync<HubException>(() => hub.LockStateAsync(), $"majburiy maydonsiz javob rad etiladi: {bad}");
        }
        status = 201;
        await Check.ThrowsAsync<HubException>(() => hub.ReportAsync(new HelperStatus
        {
            Version = "1", Hook = "off", Policy = "off", ProcessGuard = "failed", Cad = "failed", Companion = "no_session", MeshAgent = "running",
        }), "status javobi faqat 204");

        // Bo'sh hub-ca.pem tizim ildizlariga qaytmaydi.
        File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), "");
        using var empty = new HelperHub(dir, () => true, clock);
        await Check.ThrowsAsync<InvalidOperationException>(() => empty.LockStateAsync(), "bo'sh hub-ca.pem rad etiladi");
    }

    // RFC 8410 PKCS#8: sobit prefiks va 32 baytlik urug'. Kalit har sinovda yangidan yaratiladi.
    private static byte[] Ed25519Seed() =>
        [.. Convert.FromHexString("302e020100300506032b657004220420"), .. System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)];

    internal sealed class FakeRegistry : IRegistry
    {
        public Dictionary<string, uint> Values { get; } = [];
        public Func<string, bool>? Fail { get; set; }
        public bool FailReads { get; set; }
        public Action? OnWrite { get; set; }

        public string Snapshot() => string.Join('\n', Values.OrderBy(v => v.Key, StringComparer.Ordinal).Select(v => $"{v.Key}={v.Value}"));

        private string Path(string root, string key, string name)
        {
            var path = $@"{root}\{key}\{name}";
            return Fail?.Invoke(path) == true ? throw new IOException("hive yuklanmagan") : path;
        }

        public uint? Read(string root, string key, string name)
        {
            var path = Path(root, key, name);
            if (FailReads) throw new IOException("o'qilmadi");
            return Values.TryGetValue(path, out var v) ? v : null;
        }

        public void Write(string root, string key, string name, uint value)
        {
            var path = Path(root, key, name);
            OnWrite?.Invoke();
            Values[path] = value;
        }

        public void Delete(string root, string key, string name) => Values.Remove(Path(root, key, name));
    }

    private sealed class FakeGuard : IKeyboardGuard
    {
        public bool Locked { get; private set; }
        public string? Override { get; set; }
        public void Set(bool locked) => Locked = locked;
        public string Hook => Override ?? (Locked ? "active" : "off");
    }

    private sealed class FakeHub : IHelperHub
    {
        public HelperLockState? State { get; set; }
        public Task<HelperLockState>? Pending { get; set; }
        public int Polls { get; private set; }
        public bool ReportFails { get; set; }
        public bool Attempted { get; set; }
        public List<HelperStatus> Sent { get; } = [];

        public Task<HelperLockState> LockStateAsync()
        {
            Polls++;
            return Pending ?? (State is { } state ? Task.FromResult(state) : Task.FromException<HelperLockState>(new IOException("offline")));
        }

        public Task ReportAsync(HelperStatus status)
        {
            Attempted = true;
            if (ReportFails) return Task.FromException(new IOException("offline"));
            Sent.Add(status);
            return Task.CompletedTask;
        }
    }

    // Go `fakePolicy` kabi: chaqiruvlar yoziladi, muvaffaqiyatli Restore "kutilayotgan"ni tozalaydi.
    private sealed class FakePolicy(Rig rig) : IPolicy
    {
        public List<string> Applied { get; } = [];
        public int Restores { get; private set; }
        public bool Pending { get; set; }

        public void Apply(string userSid)
        {
            Applied.Add(userSid);
            Pending = true;
            if (rig.ApplyFails) throw new PolicyException("apply");
        }

        public void Restore()
        {
            Restores++;
            if (rig.RestoreFails) throw new PolicyException("restore");
            Pending = false;
        }
    }

    // Go `fakeProcGuard` kabi.
    private sealed class FakeProcesses(Rig rig) : IProcessGuard
    {
        private bool _running, _failed;
        // Ishlayotgan skan yiqilgani (Start xatosisiz `failed`).
        public bool Failing;
        public List<uint> Starts { get; } = [];
        public Func<bool>? Armed;
        public string State => _failed || (_running && Failing) ? "failed" : _running ? "active" : "off";
        public Exception? LastError => null;

        public bool Start(uint session, Func<bool> armed)
        {
            Starts.Add(session);
            Armed = armed;
            rig.Order.Add("start");
            (_running, _failed) = (!rig.StartFails, rig.StartFails);
            return _running;
        }

        public void Stop()
        {
            if (_running) rig.Order.Add("stop");
            (_running, _failed) = (false, false);
        }
    }

    private sealed class FakeShell(Rig rig) : IShell
    {
        public bool Running(uint session) => !rig.NoShell;
        public void Ensure(uint session, string userSid)
        {
            rig.Order.Add("ensure");
            rig.Ensured.Add(userSid);
        }
    }

    private sealed class Rig
    {
        public Rig()
        {
            Policy = new FakePolicy(this);
            Processes = new FakeProcesses(this);
        }
        public FakeProcesses Processes { get; private set; }
        public FakeFilter Filter { get; } = new();
        public List<string> Ensured { get; } = [];
        public List<string> Order { get; } = [];
        public bool NoShell { get; set; }
        public bool StartFails { get; set; }
        public string CadPath => Path.Combine(Path.GetDirectoryName(LockPath)!, "cad-journal.json");
        public FakeClock Clock { get; } = new() { UptimeMs = 3_600_000 };
        public string Boot { get; set; } = "reg:7";
        public FakeHub Hub { get; } = new();
        public FakePolicy Policy { get; }
        public FakeGuard Guard { get; private set; } = new();
        public bool ApplyFails { get; set; }
        public bool RestoreFails { get; set; }
        public bool DirReady { get; set; } = true;
        public string LockPath { get; } = Path.Combine(Temp(), "lock.json");
        public HelperLoop? Loop { get; private set; }
        public OsPolicyAgent? Os { get; set; }
        public Func<SoftwareAgent>? Software { get; set; }
        public Func<AccountAgent>? Accounts { get; set; }
        public IMeshService? Mesh { get; set; }
        public Func<IDisposable>? KeepAwake { get; set; }
        public Func<string?>? Legacy { get; set; }
        public AppsAgent? Apps { get; set; }
        public List<string> Log { get; } = [];

        // Yangi jarayon (avvalgisi Stop'siz o'lgan): guard yangidan, saqlangan fayllar va reyestr qoladi.
        public void Start()
        {
            Guard = new FakeGuard();
            Processes = new FakeProcesses(this);
            Loop = new HelperLoop(Hub, new LockLease(Clock, () => Boot, new LockFile(LockPath)), Policy, Guard, Processes, new FakeShell(this),
                new CadGuard(Filter, CadPath), Clock, "test", () => DirReady, log: Log.Add, os: Os, software: Software?.Invoke(), accounts: Accounts?.Invoke(),
                mesh: Mesh, keepAwake: KeepAwake, legacy: Legacy, apps: Apps);
            Loop.Start();
        }
    }
}
