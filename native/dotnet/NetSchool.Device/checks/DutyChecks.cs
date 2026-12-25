using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Task 16 (D08): dasturlar (P2g), hisoblar (P2h) va MeshAgent tiklanishi. Go `software_test.go`, `accounts_test.go`,
// `actions_test.go`, `service/{software,account,meshrecovery}_test.go`, `hub/{software,account}_test.go` vektorlari; jurnal
// namunalari Go yozgan (helper-vectors.sh).
internal static class DutyChecks
{
    private const string Id = "0b6c1f3e-5a2d-4c8b-9e1f-2a3b4c5d6e7f", Id2 = "1c7d2a4f-6b3e-4d9c-8f20-3b4c5d6e7f80";
    private static readonly string Publisher = string.Concat(Enumerable.Repeat("a1", 20)), Other = string.Concat(Enumerable.Repeat("b2", 20));
    private static readonly byte[] Content = Encoding.UTF8.GetBytes("msi baytlari");
    private static readonly string Sha = Convert.ToHexStringLower(SHA256.HashData(Content));

    public static async Task RunAsync()
    {
        ParseSoftware();
        await Install();
        SoftwareJournals();
        await SoftwareAgentChecks();
        ParseAccounts();
        AccountActions();
        AccountJournals();
        Inventory();
        await AccountAgentChecks();
        Mesh();
        await HubPaths();
    }

    private static string Temp() => Directory.CreateTempSubdirectory("ns-duty-").FullName;

    private static string Sample(string name) => Check.RepoFile("native/dotnet/NetSchool.Device/checks/fixtures/helper/" + name);

    private static byte[] Utf8(string s) => Encoding.UTF8.GetBytes(s);

    private static bool Json(byte[] a, byte[] b) => JsonNode.DeepEquals(JsonNode.Parse(a), JsonNode.Parse(b));

    // --- Dasturlar ---

    private static byte[] Action(string type = "install", string format = "msi", string? id = null, string? publishers = null, string? sha = null, long? size = null) =>
        Utf8($$$"""{"action":{"id":"{{{id ?? Id}}}","type":"{{{type}}}","format":"{{{format}}}","sha256":"{{{sha ?? Sha}}}","size":{{{size ?? Content.Length}}},"publishers":[{{{publishers ?? $"\"{Publisher}\""}}}]}}""");

    private static void ParseSoftware()
    {
        var a = SoftwareAction.Parse(Action())!;
        Check.True(a is { Id: Id, Type: "install", Format: "msi" } && a.Sha256 == Sha && a.Size == Content.Length && a.Publishers.SequenceEqual([Publisher]), "dastur amali o'qildi");
        Check.True(SoftwareAction.Parse(Utf8("""{"action":null}""")) == null, "amal yo'q: null");
        var good = Encoding.UTF8.GetString(Action());
        foreach (var bad in new[]
        {
            "{", "[]", good.Replace(Id, "../x"), good.Replace("\"install\"", "\"run\""), good.Replace(Sha, "zz"), good.Replace(Sha, @"..\\..\\evil"),
            good.Replace($"\"size\":{Content.Length}", "\"size\":0"), good.Replace(Publisher, "abc"), good.Replace($"\"{Publisher}\"", "1"),
        })
            Check.Throws<InvalidDataException>(() => SoftwareAction.Parse(Utf8(bad)), $"yaroqsiz amal rad etiladi: {bad}");
        foreach (var (sent, expected) in new[] { ("msi", "msi"), ("deb", "deb"), ("rpm", "rpm"), ("pkg", "pkg"), ("nsu", "nsu"), ("future", "msi"), ("", "msi") })
            Check.Eq(SoftwareAction.Parse(Action(format: sent))!.Format, expected, $"format '{sent}'");
        Check.Eq(SoftwareAction.Parse(Utf8(good.Replace("\"format\":\"msi\",", "")))!.Format, "msi", "format yo'q (eski hub): msi");
    }

    private static async Task<(SoftwareResult Result, FakeInstaller Installer, FakeSoftwareHub Hub)> Execute(byte[] action, Action<FakeInstaller>? installer = null,
        Action<FakeSoftwareHub>? hub = null)
    {
        var (ins, server, dir) = (new FakeInstaller(), new FakeSoftwareHub(), Temp());
        installer?.Invoke(ins);
        hub?.Invoke(server);
        try
        {
            var result = await SoftwareInstall.RunAsync(SoftwareAction.Parse(action)!, () => dir, server, ins, default);
            return (result!, ins, server);
        }
        finally
        {
            Check.True(Directory.GetFiles(dir).Length == 0, "yuklangan fayl qolmadi");
        }
    }

    private static async Task Install()
    {
        var (result, ins, _) = await Execute(Action());
        Check.True(result == new SoftwareResult("done") && ins.Runs.SequenceEqual([$"install {Sha}.msi"]) && ins.Verified.SequenceEqual(ins.Runs.Select(r => r.Split(' ')[1])),
            "tekshirilgan faylning o'zi ishga tushadi");

        foreach (var (type, exit, expected) in new[]
        {
            ("install", 3010, new SoftwareResult("done", RebootRequired: true)),
            ("install", 1603, new SoftwareResult("failed", "msi_1603")),
            ("install", 1605, new SoftwareResult("failed", "msi_1605")),
            ("uninstall", 1605, new SoftwareResult("done", "not_installed")),
            ("uninstall", 0, new SoftwareResult("done")),
            ("install", -2147024894, new SoftwareResult("failed", "msi_2147942402")),
        })
        {
            (result, ins, _) = await Execute(Action(type), i => i.Exit = exit);
            Check.True(result == expected && ins.Runs.Single().StartsWith(type, StringComparison.Ordinal), $"{type} {exit}: {result}");
        }

        foreach (var (name, body, code) in new[]
        {
            ("boshqa baytlar", "msi baytlarX", "checksum_mismatch"), ("qisqa fayl", "msi", "checksum_mismatch"), ("ortiqcha baytlar", "msi baytlarix", "checksum_mismatch"),
        })
        {
            (result, ins, _) = await Execute(Action(), hub: h => h.Package = Utf8(body));
            Check.True(result == new SoftwareResult("failed", code) && ins.Runs.Count == 0 && ins.Verified.Count == 0, $"{name}: hech narsa tekshirilmaydi va ishlamaydi");
        }
        (result, ins, _) = await Execute(Action(), i => i.SignError = new InvalidDataException("imzo yo'q"));
        Check.True(result == new SoftwareResult("failed", "unsigned") && ins.Runs.Count == 0, "imzosiz: ishlamaydi");
        foreach (var type in new[] { "install", "uninstall" })
            foreach (var (name, list) in new[] { ("boshqa noshir", $"\"{Other}\""), ("bo'sh ro'yxat", "") })
            {
                (result, ins, _) = await Execute(Action(type, publishers: list));
                Check.True(result == new SoftwareResult("failed", "publisher_not_allowed") && ins.Runs.Count == 0, $"{type}, {name}: ishlamaydi");
            }
        (result, _, _) = await Execute(Action(publishers: $"\"{Other}\",\"{Publisher}\""));
        Check.Eq(result.Outcome, "done", "eski va yangi sertifikat birga turadi");

        foreach (var (type, format, code) in new[] { ("install", "nsu", "format_unsupported"), ("uninstall", "deb", "format_unsupported"), ("update", "nsu", "not_supported"), ("update", "msi", "not_supported") })
        {
            var (refused, never, server) = await Execute(Action(type, format));
            Check.True(refused == new SoftwareResult("failed", code) && never.Runs.Count == 0 && server.Downloads == 0, $"{type}/{format}: yuklanmasdan {code}");
        }

        await Check.ThrowsAsync<IOException>(() => Execute(Action(), hub: h => h.DownloadError = new IOException("tarmoq")), "yuklash xatosi: natija yo'q, qayta urinish mumkin");
        await Check.ThrowsAsync<InvalidDataException>(() => Execute(Action(size: (1L << 31) + 1)), "katalog chegarasidan katta paket yuklanmaydi");
        (result, _, _) = await Execute(Action(), i => i.Run = _ => Task.FromException<int>(new OperationCanceledException()));
        Check.Eq(result, new SoftwareResult("failed", "timeout"), "msiexec muddati o'tdi: timeout");

        using var stop = new CancellationTokenSource();
        var dir = Temp();
        var cancelled = new FakeInstaller { OnSign = stop.Cancel };
        await Check.ThrowsAsync<OperationCanceledException>(() => SoftwareInstall.RunAsync(SoftwareAction.Parse(Action())!, () => dir, new FakeSoftwareHub(), cancelled, stop.Token),
            "bekor qilingach msiexec boshlanmaydi");
        Check.True(cancelled.Runs.Count == 0, "msiexec chaqirilmadi");

        Check.Eq(Encoding.UTF8.GetString(JsonSerializer.SerializeToUtf8Bytes(new SoftwareResult("done"), JsonSerializerOptions.Web)), """{"outcome":"done"}""",
            "natija tanasi Go bilan bir xil (strictObject)");
    }

    private static void SoftwareJournals()
    {
        var go = File.ReadAllBytes(Sample("software-journal.json"));
        var path = Path.Combine(Temp(), "software-journal.json");
        File.WriteAllBytes(path, go);
        var journal = SoftwareJournal.Open(path);
        Check.True(journal.Done(Id) && journal.Done(Id2) && journal.Unreported() == new SoftwareEntry(Id2, new("failed", "msi_1603"), false), "Go yozgan dasturlar jurnali o'qiladi");
        journal.MarkReported("yo'q");
        Check.True(File.ReadAllBytes(path).SequenceEqual(go), "jurnal aynan Go baytlari bilan qayta yoziladi");
        journal.MarkReported(Id2);
        Check.True(journal.Unreported() == null && SoftwareJournal.Open(path).Unreported() == null && journal.Done(Id2), "yuborilgan belgisi saqlanadi");
        for (var i = 0; i < 100; i++) journal.Add($"a{i}", new("done"));
        var reopened = SoftwareJournal.Open(path);
        Check.True(!reopened.Done(Id) && !reopened.Done(Id2) && reopened.Done("a0") && reopened.Done("a99"), "oxirgi 100 ta amal saqlanadi");
        Check.True(Directory.GetFiles(Path.GetDirectoryName(path)!).Length == 1, "vaqtinchalik fayl qolmadi");
        File.WriteAllText(path, "null");
        Check.True(SoftwareJournal.Open(path).Unreported() == null, "Go nil ro'yxati: bo'sh jurnal");
        foreach (var bad in new[] { "", "{", "{}", "[null]", """[{"id":"","result":{"outcome":"done"}}]""", """[{"id":"a"}]""", """[{"id":"a","result":{"outcome":"maybe"}}]""" })
        {
            File.WriteAllText(path, bad);
            Check.Throws<InvalidDataException>(() => SoftwareJournal.Open(path), $"buzilgan jurnal bo'sh deb o'qilmaydi: {bad}");
        }
    }

    private static async Task Settle(SoftwareAgent agent, long now)
    {
        for (var i = 0; i < 500; i++)
        {
            agent.Step(now);
            if (agent.Running is { } job) await Task.WhenAny(job);
            else if (!agent.Busy) return;
            await Task.Delay(1);
        }
        throw new InvalidOperationException("agent tinchimadi");
    }

    private sealed class Software
    {
        public readonly FakeSoftwareHub Hub = new() { Action = Action() };
        public readonly FakeInstaller Installer = new();
        public readonly string Dir = Temp();
        public readonly List<string> Logs = [];
        public string Journal => Path.Combine(Dir, "software-journal.json");
        public SoftwareAgent Agent() => new(Hub, Installer, () => Dir, Journal, Logs.Add);
    }

    private static async Task SoftwareAgentChecks()
    {
        var w = new Software();
        var agent = w.Agent();
        await Settle(agent, 0);
        Check.True(w.Hub.Fetches == 0, "ishorasiz hub so'ralmaydi");
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 3_600_000);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Reports.SequenceEqual([$$"""{{Id}} {"outcome":"done"}"""]), "amal bir marta bajariladi va yuboriladi");
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Fetches == 1 && w.Hub.Reports.Count == 1, "qayta ishga tushgan xizmat ham bajarmaydi");
        // Hub boshqa ishora bilan jurnaldagi amalni qayta bersa ham bajarilmaydi.
        agent.Hint(Id2);
        await Settle(agent, 0);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Fetches == 2, "jurnaldagi amal qayta yetkazilsa bajarilmaydi");

        w = new Software();
        w.Hub.ReportError = new IOException("tarmoq");
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Reports.Count == 0 && File.Exists(w.Journal), "natija yuborilmasdan oldin yozilgan");
        w.Hub.ReportError = null;
        agent.Hint(null);
        await Settle(agent, 29_999);
        Check.True(w.Hub.Reports.Count == 0, "30 s dan oldin qayta yuborilmaydi");
        await Settle(agent, 30_000);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Reports.Count == 1, "natija ishorasiz ham qayta yuboriladi");

        w = new Software();
        w.Hub.ReportError = new HubException(HubErrorKind.Http, 403, "scope_denied", null);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 60_000);
        w.Hub.ReportError = null;
        await Settle(w.Agent(), 120_000);
        Check.True(w.Hub.Reports.Count == 0 && SoftwareJournal.Open(w.Journal).Unreported() == null, "hub rad etgan natija qayta yuborilmaydi");

        w = new Software();
        w.Hub.DownloadError = new HubException(HubErrorKind.Network, null, null, null, "uzildi");
        agent = w.Agent();
        agent.Hint(Id);
        for (var i = 0; i < 8; i++) await Settle(agent, i * 30_000);
        Check.True(w.Hub.Downloads == 5 && w.Installer.Runs.Count == 0 && w.Hub.Reports.SequenceEqual([$$"""{{Id}} {"outcome":"failed","code":"download_failed"}"""]),
            "yuklash 5 marta uriniladi, keyin download_failed");

        // Jurnalga yozilmagan natija yuborilmaydi va keyingi amal olinmaydi.
        w = new Software();
        agent = w.Agent();
        await Settle(agent, 0);
        Directory.CreateDirectory(w.Journal);
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 30_000);
        Check.True(w.Installer.Runs.Count == 1 && w.Hub.Reports.Count == 0 && w.Hub.Fetches == 1, "yozilmagan natija yuborilmaydi, amal takrorlanmaydi");
        Directory.Delete(w.Journal);
        await Settle(agent, 60_000);
        Check.True(w.Hub.Reports.Count == 1 && w.Installer.Runs.Count == 1, "yozish tiklangach yuboriladi");

        // To'xtash: tugagan natija saqlanadi (persist), Go'ga topshirishda esa jurnalga tegilmaydi.
        foreach (var persist in new[] { true, false })
        {
            w = new Software();
            w.Installer.Exit = 3010;
            agent = w.Agent();
            agent.Hint(Id);
            agent.Step(0);
            await (agent.Running ?? throw new InvalidOperationException("amal boshlanmadi"));
            agent.Stop(persist);
            Check.True(File.Exists(w.Journal) == persist, $"Stop(persist: {persist}): jurnal {(persist ? "yozildi" : "yozilmadi")}");
            if (persist) Check.True(SoftwareJournal.Open(w.Journal).Unreported() == new SoftwareEntry(Id, new("done", RebootRequired: true), false), "natija saqlandi");
        }

        // msiexec ishlayotganda to'xtash: bekor qilinadi, jurnalga yozilmaydi, keyingi ishga tushishda qayta bajariladi.
        w = new Software();
        // Asinxron davom: aks holda test davomi msiexec oqimida yurib, Stop o'zini o'zi kutardi.
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        w.Installer.Run = async ct =>
        {
            started.SetResult();
            await Task.Delay(Timeout.Infinite, ct);
            return 0;
        };
        agent = w.Agent();
        agent.Hint(Id);
        agent.Step(0);
        await started.Task;
        var running = agent.Running!;
        agent.Stop(persist: true);
        Check.True(running.IsCanceled && !File.Exists(w.Journal) && w.Hub.Reports.Count == 0, "to'xtashda msiexec bekor qilinadi, natija yozilmaydi");
        w.Installer.Run = null;
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        Check.True(w.Installer.Runs.Count == 2 && w.Hub.Reports.Count == 1, "tugamagan amal keyingi ishga tushishda bajariladi");

        // Buzilgan jurnal: hech narsa bajarilmaydi va fayl o'zgarmaydi.
        w = new Software();
        File.WriteAllText(w.Journal, "{buzuq");
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 60_000);
        Check.True(w.Hub.Fetches == 0 && w.Installer.Runs.Count == 0 && File.ReadAllText(w.Journal) == "{buzuq" && w.Logs.Any(l => l.Contains("to'xtatildi")),
            "buzilgan jurnal: amallar to'xtatiladi");

        // Go helper jurnali: yuborilmagan natija yuboriladi, bajarilgan amal qayta ishlamaydi.
        w = new Software();
        File.Copy(Sample("software-journal.json"), w.Journal);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        Check.True(w.Hub.Fetches == 0 && w.Installer.Runs.Count == 0 && w.Hub.Reports.SequenceEqual([$$"""{{Id2}} {"outcome":"failed","code":"msi_1603"}"""]),
            "egalik olish: Go natijasi yuboriladi, amal qayta bajarilmaydi");

        // Bekor qilingan amalning kechikkan javobi bajarilmaydi.
        w = new Software();
        var slow = new TaskCompletionSource<byte[]>();
        w.Hub.Fetch = () => slow.Task;
        agent = w.Agent();
        agent.Hint(Id);
        agent.Step(0);
        agent.Hint(null);
        slow.SetResult(Action());
        await Settle(agent, 0);
        Check.True(w.Installer.Runs.Count == 0 && w.Hub.Downloads == 0, "ishora yo'qolgach eski javob tashlanadi");
    }

    // --- Hisoblar ---

    private const string SidStudent = "S-1-5-21-1-2-3-1001", SidTeacher = "S-1-5-21-1-2-3-1002", SidBuiltin = "S-1-5-21-1-2-3-500";
    private static readonly AdminMember Student = new(SidStudent, "student", "local", true, false), Teacher = new(SidTeacher, "teacher", "local", true, false),
        BuiltIn = new(SidBuiltin, "Administrator", "local", false, true), DomainAdmins = new("S-1-5-21-9-9-9-512", @"DOM\admins", "group", true, false),
        DomainUser = new("S-1-5-21-9-9-9-1100", @"DOM\ali", "domain", true, false);

    private static byte[] AccountJson(string type, string accounts, string id = Id) => Utf8($$$"""{"action":{"id":"{{{id}}}","type":"{{{type}}}","accounts":{{{accounts}}}}}""");

    private static void ParseAccounts()
    {
        var a = AccountAction.Parse(AccountJson("demote", """["student","O'quvchi 2"]"""))!;
        Check.True(a.Id == Id && a.Type == "demote" && a.Accounts.SequenceEqual(["student", "O'quvchi 2"]), "hisob amali o'qildi");
        Check.True(AccountAction.Parse(Utf8("""{"action":null}""")) == null, "amal yo'q: null");
        foreach (var bad in new[]
        {
            Utf8("{"), AccountJson("delete", """["student"]"""), AccountJson("demote", "[]"), AccountJson("demote", """[""]"""), AccountJson("demote", """["  "]"""),
            AccountJson("demote", """["PC\\student"]"""), AccountJson("restore", """["a/b"]"""), AccountJson("restore", """["a@b"]"""), AccountJson("demote", """["a\u0000b"]"""),
            AccountJson("demote", $"[\"{new string('a', 105)}\"]"), AccountJson("demote", """["1","2","3","4","5","6","7","8","9","10","11"]"""),
            AccountJson("demote", """["student"]""", "../status"), AccountJson("demote", "[1]"), AccountJson("demote", "null"),
        })
            Check.Throws<InvalidDataException>(() => AccountAction.Parse(bad), $"yaroqsiz hisob amali: {Encoding.UTF8.GetString(bad)}");
    }

    private static AccountResult Ok(string name, string? code = null) => new(name, "done", code);
    private static AccountResult No(string name, string code) => new(name, "failed", code);

    private static void Want(List<AccountResult> got, string what, params AccountResult[] expected) =>
        Check.True(got.SequenceEqual(expected), $"{what} ({string.Join(", ", got.Select(r => $"{r.Account}:{r.Outcome}:{r.Code}"))})");

    private static List<AccountResult> Run(FakeSam sam, string type, string console, params string[] names) =>
        AccountExecution.Execute(sam, sam.Journal(), new AccountAction(Guid.NewGuid().ToString(), type, names), console, default);

    private static void AccountActions()
    {
        var w = new FakeSam([Student, Teacher]);
        Want(Run(w, "demote", "", "student"), "standartga o'tkazildi", Ok("student"));
        Check.True(w.Calls.SequenceEqual([$"AddUser {SidStudent}", "save", $"RemoveAdmin {SidStudent}", "save"]) && !w.AdminSids.Contains(SidStudent),
            "tartib: Users, jurnal, Administrators'dan chiqarish");
        Check.True(w.Journal().Demoted.SequenceEqual([new DemotedAccount(SidStudent, "student")]) && w.Journal().Unreported() != null, "diskda o'tkazilgan hisob va natija");

        w = new FakeSam([Student, Teacher, BuiltIn]);
        Want(Run(w, "demote", "", "student", "teacher"), "oxirgi lokal admin olinmaydi", No("student", "no_other_admin"), No("teacher", "no_other_admin"));
        w.Untouched();
        w = new FakeSam([Student, DomainAdmins, DomainUser]);
        Want(Run(w, "demote", "", "student"), "domen admini 'boshqa admin' emas", No("student", "no_other_admin"));
        w.Untouched();
        Want(Run(new FakeSam([Student, BuiltIn with { Enabled = true }]), "demote", "", "student"), "yoqilgan ichki Administrator hisoblanadi", Ok("student"));
        w = new FakeSam([Student, Teacher with { Enabled = AccountRules.Enabled(0, 1, 1_800_000_000) }]);
        Want(Run(w, "demote", "", "student"), "muddati o'tgan admin hisoblanmaydi", No("student", "no_other_admin"));
        w.Untouched();

        w = new FakeSam([Teacher, BuiltIn, DomainUser, DomainAdmins]);
        Want(Run(w, "demote", "", "Administrator", "ali", "admins"), "ichki va domen hisoblari o'tkazilmaydi",
            No("Administrator", "builtin_account"), No("ali", "not_local"), No("admins", "not_local"));
        Want(Run(w, "restore", "", "Administrator", "ali"), "o'tkazilmagan hisob qaytarilmaydi", No("Administrator", "not_journaled"), No("ali", "not_journaled"));
        w.Untouched();
        // RID 500 portda Builtin deb belgilanmasa ham olinmaydi.
        w = new FakeSam([BuiltIn with { Builtin = false, Enabled = true }, Teacher]);
        Want(Run(w, "demote", "", "Administrator"), "RID 500 hech qachon olinmaydi", No("Administrator", "builtin_account"));
        w.Untouched();

        w = new FakeSam([Teacher], new AdminMember("S-1-5-21-1-2-3-1005", "guest1", "local", true, false));
        Want(Run(w, "demote", "", "nobody", "guest1"), "noma'lum va standart hisoblar", No("nobody", "account_not_found"), Ok("guest1", "already_standard"));
        w.Untouched();
        Check.True(w.Journal().Demoted.Count == 0, "biz o'tkazmagan hisob jurnalda yo'q");

        Want(Run(new FakeSam([Student, Teacher]), "demote", SidStudent, "student"), "konsol foydalanuvchisi qayta kirishi kerak", Ok("student", "relogon_required"));
        w = new FakeSam([Student, Teacher]);
        Want(Run(w, "demote", "", "STUDENT"), "nom registrga sezgir emas", Ok("STUDENT"));
        Want(Run(w, "restore", "", "Student"), "qaytarish ham", Ok("Student"));
        Check.True(w.AdminSids.Contains(SidStudent), "hisob qaytdi");

        w = new FakeSam([Student, Teacher], new AdminMember("S-1-5-21-1-2-3-1005", "guest1", "local", true, false));
        Run(w, "demote", "", "student");
        w.Calls.Clear();
        Want(Run(w, "restore", "", "guest1", "nobody", "student"), "faqat jurnaldagisi qaytadi", No("guest1", "not_journaled"), No("nobody", "not_journaled"), Ok("student"));
        Check.True(w.Calls.SequenceEqual([$"AddAdmin {SidStudent}", "save"]) && w.Journal().Demoted.Count == 0, "jurnaldan o'chirish va natija bitta saqlashda");

        w = new FakeSam([Student, Teacher]);
        Run(w, "demote", "", "student");
        w.Calls.Clear();
        w.Users = [Teacher];
        Want(Run(w, "restore", "", "student"), "o'chirilgan hisob", No("student", "account_not_found"));
        w.Users = [Teacher, Student with { Sid = "S-1-5-21-1-2-3-2001" }];
        Want(Run(w, "restore", "", "student"), "shu nomli yangi hisob admin qilinmaydi", No("student", "not_journaled"));
        w.Untouched();

        w = new FakeSam([Student, Teacher]);
        Run(w, "demote", "", "student");
        w.AddAdminError = new IOException("sam");
        Want(Run(w, "restore", "", "student"), "qaytarish yiqildi", No("student", "system_error"));
        Check.True(w.Journal().Demoted.Count == 1, "yozuv qoladi");

        w = new FakeSam([Student, Teacher]) { RemoveError = new IOException("sam") };
        Want(Run(w, "demote", SidStudent, "student"), "chiqarish yiqildi", No("student", "system_error"));
        Check.True(w.Journal().Demoted.Single().Sid == SidStudent, "yozuv qoladi (qaytarish zararsiz)");

        foreach (var (name, broken) in new (string, Action<FakeSam>)[]
        {
            ("Users'ga qo'shilmadi", s => s.AddUserError = new IOException("sam")), ("jurnal saqlanmadi", s => s.SaveError = new IOException("disk")),
            ("adminlar o'qilmadi", s => s.AdminsError = new IOException("netapi")), ("hisob o'qilmadi", s => s.LookupError = new IOException("netapi")),
        })
        {
            w = new FakeSam([Student, Teacher]);
            broken(w);
            var journal = w.Journal();
            Want(AccountExecution.Execute(w, journal, new AccountAction(Id, "demote", ["student"]), "", default), $"{name}: huquq olinmaydi", No("student", "system_error"));
            Check.True(w.AdminSids.Contains(SidStudent) && !w.Calls.Contains($"RemoveAdmin {SidStudent}") && journal.Demoted.Count == 0, $"{name}: hisob o'zgarmadi");
        }
        w = new FakeSam([Student, Teacher]);
        Want(Run(w, "delete", "", "student"), "noma'lum amal turi", No("student", "system_error"));
        w.Untouched();

        // To'xtayotgan xizmat: bekor qilingach huquq olinmaydi va amal bajarilgan deb yozilmaydi.
        w = new FakeSam([Student, Teacher]);
        using var stop = new CancellationTokenSource();
        w.OnAddUser = stop.Cancel;
        var stopped = w.Journal();
        Check.Throws<OperationCanceledException>(() => AccountExecution.Execute(w, stopped, new AccountAction(Id, "demote", ["student"]), "", stop.Token), "bekor qilingan amal uziladi");
        Check.True(w.AdminSids.Contains(SidStudent) && !w.Journal().Done(Id), "huquq olinmadi, amal bajarilgan deb yozilmadi");

        // Bekor qilish jurnal yozilgan lahzada: RemoveAdmin oldidagi tekshiruv.
        w = new FakeSam([Student, Teacher]);
        using var late = new CancellationTokenSource();
        w.OnSave = late.Cancel;
        var saving = w.Journal();
        Check.Throws<OperationCanceledException>(() => AccountExecution.Execute(w, saving, new AccountAction(Id, "demote", ["student"]), "", late.Token), "jurnaldan keyin bekor qilindi");
        Check.True(w.AdminSids.Contains(SidStudent) && w.Calls.SequenceEqual([$"AddUser {SidStudent}", "save"]), "Administrators'dan chiqarilmadi");

        w = new FakeSam([Teacher]);
        var fifty = w.Journal();
        for (var i = 0; i <= 50; i++) AccountExecution.Execute(w, fifty, new AccountAction($"a{i}", "demote", ["nobody"]), "", default);
        var saved = w.Journal();
        Check.True(saved.Processed.Count == 50 && !saved.Done("a0") && saved.Done("a1"), "oxirgi 50 amal");
        saved.MarkReported("a1");
        Check.True(w.Journal().Unreported()!.Id == "a2" && w.Journal().Done("a1"), "yuborilgani belgilandi");
    }

    private static void AccountJournals()
    {
        var go = File.ReadAllBytes(Sample("accounts-journal.json"));
        var written = new List<byte[]>();
        var journal = new AccountJournal(go, written.Add);
        const string name = "Ўқувчи <1>";
        Check.True(journal.Demoted.SequenceEqual([new DemotedAccount(SidStudent, name)]) && journal.Done(Id), "Go yozgan hisoblar jurnali o'qiladi (kirill nom)");
        Want(journal.Unreported()!.Results!, "Go natijalari", Ok(name), No("nobody", "account_not_found"));
        journal.Persist();
        Check.True(Json(written.Single(), go), "qayta yozilgan jurnal Go bilan bir xil ma'noda");
        var empty = new AccountJournal(File.ReadAllBytes(Sample("accounts-journal-empty.json")), written.Add);
        Check.True(empty.Demoted.Count == 0 && empty.Done(Id2), "Go nil ro'yxati (demoted: null)");
        Check.True(new AccountJournal(Utf8("""{"demoted":null,"processed":null}"""), written.Add) is { Demoted.Count: 0, Processed.Count: 0 }, "ikkala ro'yxat null");

        var path = Path.Combine(Temp(), "accounts-journal.json");
        Check.True(AccountJournal.Open(path).Demoted.Count == 0, "yo'q fayl: bo'sh jurnal");
        foreach (var bad in new[] { "", "{", "null", """{"demoted":[{"sid":"","name":"x"}]}""", """{"demoted":[null]}""", """{"processed":[{"id":""}]}""" })
        {
            File.WriteAllText(path, bad);
            Check.Throws<InvalidDataException>(() => AccountJournal.Open(path), $"buzuq hisoblar jurnali o'qilmaydi: {bad}");
        }
    }

    private static void Inventory()
    {
        Check.Eq(AccountRules.Classify("PC-01", @"PC-01\student", 1), ("local", "student"), "lokal hisob");
        Check.Eq(AccountRules.Classify("PC-01", @"pc-01\student", 1), ("local", "student"), "registrsiz kompyuter nomi");
        Check.Eq(AccountRules.Classify("PC-01", @"UNI\ali", 1), ("domain", @"UNI\ali"), "domen hisobi");
        Check.Eq(AccountRules.Classify("PC-01", @"UNI\Domain Admins", 2), ("group", @"UNI\Domain Admins"), "domen guruhi");
        Check.Eq(AccountRules.Classify("PC-01", @"NT AUTHORITY\INTERACTIVE", 5), ("group", @"NT AUTHORITY\INTERACTIVE"), "taniqli guruh");
        Check.Eq(AccountRules.Classify("PC-01", "", 8), ("domain", ""), "noma'lum SID");
        foreach (var (flags, expires, expected) in new (uint, uint, bool)[]
        {
            (0, uint.MaxValue, true), (2, uint.MaxValue, false), (3, 1_900_000_000, false), (0, 1_800_000_001, true), (0, 1_800_000_000, false),
            (0, 1_700_000_000, false), (0, 0, false), (0x10 | 0x800000, uint.MaxValue, true),
        })
            Check.Eq(AccountRules.Enabled(flags, expires, 1_800_000_000), expected, $"yoqilganlik flags={flags} expires={expires}");

        var sam = new FakeSam([]);
        var inventory = AccountAgent.Collect(sam, null);
        var status = new HelperStatus { Version = "1", Hook = "off", Policy = "off", ProcessGuard = "off", Cad = "off", Companion = "no_session", MeshAgent = "running", Inventory = inventory };
        Check.True(JsonSerializer.Serialize(status, JsonSerializerOptions.Web)
            .Contains("""
                "inventory":{"admins":[],"consoleUser":null,"domainJoined":false,"edition":"Professional","build":19045}
                """, StringComparison.Ordinal), "inventar Go bilan bir xil, consoleUser: null yuboriladi");

        var full = status with { Features = ["software"], Inventory = AccountAgent.Collect(new FakeSam([Student]), (1, SidStudent)) with { Demoted = ["teacher"] } };
        Check.True(JsonSerializer.Serialize(full, JsonSerializerOptions.Web).EndsWith("""
            "features":["software"],"hook":"off","policy":"off","processGuard":"off","cad":"off","companion":"no_session","meshAgent":"running","inventory":{"admins":[{"sid":"S-1-5-21-1-2-3-1001","name":"student","kind":"local","enabled":true,"builtin":false}],"consoleUser":{"sid":"S-1-5-21-1-2-3-1001","name":"student","admin":false},"domainJoined":false,"edition":"Professional","build":19045,"demoted":["teacher"]}}
            """, StringComparison.Ordinal), "to'liq inventar maydon nomlari shartnomaga mos");

        var many = Enumerable.Repeat(Teacher, 101).ToList();
        many[0] = new("S-1-5-21-9", "", "domain", true, false);
        many[1] = new("S-1-5-21-8", new string('ў', 300), "group", true, false);
        many[2] = new("S-1-5-21-7", new string('a', 255) + "😀", "group", true, false);
        inventory = AccountAgent.Collect(new FakeSam(many), (1, SidStudent));
        Check.True(inventory.Admins.Count == 100 && inventory.Admins[0].Name == "S-1-5-21-9" && inventory.Admins[1].Name.Length == 256 && inventory.Admins[2].Name.Length == 255,
            "hub chegaralari: 100 a'zo, 256 UTF-16 birlik, juft belgi kesilmaydi");
        Check.True(inventory.ConsoleUser?.Name == "student", "konsol foydalanuvchisi");
        sam = new FakeSam([Student]) { ConsoleError = new IOException("token") };
        Check.Throws<IOException>(() => AccountAgent.Collect(sam, (1, SidStudent)), "konsol aniqlanmasa inventar yo'q");
    }

    private static async Task Settle(AccountAgent agent, long now, (uint, string)? session = null)
    {
        agent.Step(now, session, true);
        for (var i = 0; i < 500 && agent.Busy; i++)
        {
            await Task.Delay(2);
            agent.Step(now, session, true);
        }
        if (agent.Busy) throw new InvalidOperationException("agent tinchimadi");
    }

    private sealed class Accounts
    {
        public readonly FakeAccountHub Hub = new() { Action = AccountJson("demote", """["student"]""") };
        public readonly FakeSam Sam = new([Student, Teacher]);
        public readonly string Journal = Path.Combine(Temp(), "accounts-journal.json");
        public readonly List<string> Logs = [];
        public AccountAgent Agent() => new(Hub, Sam, Journal, Logs.Add);
    }

    private static async Task AccountAgentChecks()
    {
        var session = ((uint)1, SidStudent);
        var w = new Accounts();
        var agent = w.Agent();
        await Settle(agent, 0, session);
        Check.True(w.Hub.Fetches == 0 && agent.Inventory is { Demoted: null }, "ishorasiz so'ralmaydi, inventar yig'ildi");
        agent.Hint(Id);
        await Settle(agent, 1_000, session);
        Check.True(w.Hub.Reports.SequenceEqual([$$"""{{Id}} {"results":[{"account":"student","outcome":"done","code":"relogon_required"}]}"""]) && !w.Sam.AdminSids.Contains(SidStudent),
            "amal bajarildi va yuborildi");
        Check.True(agent.Inventory is { Demoted: ["student"], Admins.Count: 1 }, "amaldan keyin inventar yangilandi va demoted qo'shildi");

        w = new Accounts();
        w.Hub.ReportError = new IOException("tarmoq");
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        agent.Hint(Id);
        await Settle(agent, 1_000);
        Check.True(w.Hub.ReportAttempts == 1, "30 s dan oldin qayta yuborilmaydi");
        w.Hub.ReportError = null;
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 30_000);
        await Settle(agent, 90_000);
        Check.True(w.Sam.Calls.Count(c => c.StartsWith("RemoveAdmin", StringComparison.Ordinal)) == 1 && w.Hub.Fetches == 1 && w.Hub.Reports.Count == 1,
            "qayta yetkazilgan amal takrorlanmaydi, natija bir marta qabul qilinadi");

        w = new Accounts();
        w.Hub.ReportError = new HubException(HubErrorKind.Http, 500, null, null);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        agent.Hint(null);
        await Settle(agent, 29_000);
        await Settle(agent, 30_000);
        Check.Eq(w.Hub.ReportAttempts, 2, "5xx: 30 s dan keyin, ishora yo'q bo'lsa ham");

        w = new Accounts();
        w.Hub.ReportError = new HubException(HubErrorKind.Http, 403, "scope_denied", null);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 60_000);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 120_000);
        Check.True(w.Hub.ReportAttempts == 1 && w.Hub.Fetches == 1 && w.Logs.Count(l => l.Contains("rad etdi")) == 1, "rad etilgan natija qayta yuborilmaydi");
        foreach (var status in new[] { 401, 408, 429, 503 })
            Check.True(!HubReports.Rejected(new HubException(HubErrorKind.Http, status, null, null)), $"{status} rad etish emas");
        Check.True(!HubReports.Rejected(new IOException()) && HubReports.Rejected(new HubException(HubErrorKind.Http, 400, null, null)), "400 rad etish, tarmoq emas");

        w = new Accounts();
        File.WriteAllText(w.Journal, "{buzuq");
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0);
        await Settle(agent, 1_000);
        Check.True(w.Hub.Fetches == 0 && w.Sam.Calls.Count == 0 && File.ReadAllText(w.Journal) == "{buzuq", "buzuq jurnal: hech narsa o'zgarmaydi");
        File.Delete(w.Journal);
        w.Hub.FetchError = new IOException("tarmoq");
        await Settle(agent, 30_000);
        await Settle(agent, 31_000);
        Check.True(w.Hub.Fetches == 1 && w.Sam.Calls.Count == 0, "olib bo'lmadi: 30 s kutiladi");
        w.Hub.FetchError = null;
        await Settle(agent, 60_000);
        Check.True(w.Hub.Reports.Count == 1, "keyingi urinishda bajarildi");

        // Tekshirilmagan katalog: jurnalga tegilmaydi, inventar yig'iladi.
        w = new Accounts();
        agent = w.Agent();
        agent.Hint(Id);
        for (var i = 0; i < 100; i++)
        {
            agent.Step(0, session, false);
            await Task.Delay(1);
        }
        Check.True(w.Hub.Fetches == 0 && !File.Exists(w.Journal) && agent.Inventory != null, "katalog tekshirilmaguncha amal yo'q");

        // To'xtash: davom etayotgan amal keyingi huquqni o'zgartirmaydi.
        w = new Accounts();
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        w.Sam.OnAddUser = () =>
        {
            entered.Set();
            release.Wait(TimeSpan.FromSeconds(10));
        };
        agent = w.Agent();
        agent.Hint(Id);
        agent.Step(0, session, true);
        for (var i = 0; i < 500 && agent.Running == null; i++)
        {
            await Task.Delay(2);
            agent.Step(0, session, true);
        }
        entered.Wait(TimeSpan.FromSeconds(10));
        var job = agent.Running!;
        var stopping = Task.Run(agent.Stop);
        await Task.Delay(50);
        release.Set();
        await stopping;
        await Task.WhenAny(job);
        Check.True(w.Sam.AdminSids.Contains(SidStudent) && !w.Sam.Calls.Any(c => c.StartsWith("RemoveAdmin", StringComparison.Ordinal)), "to'xtashdan keyin huquq olinmaydi");

        // Go helper jurnali: natija yuboriladi, amal takrorlanmaydi, o'tkazilgan hisob inventarda va qaytariladi.
        w = new Accounts();
        File.Copy(Sample("accounts-journal.json"), w.Journal);
        w.Sam.Users = [new(SidStudent, "Ўқувчи <1>", "local", true, false), Teacher];
        w.Sam.AdminSids.Remove(SidStudent);
        agent = w.Agent();
        agent.Hint(Id);
        await Settle(agent, 0, session);
        Check.True(w.Hub.Fetches == 0 && w.Sam.Calls.Count == 0 && w.Hub.Reports.Count == 1 && agent.Inventory is { Demoted: ["Ўқувчи <1>"] }, "egalik olish: Go jurnali");
        w.Hub.Action = AccountJson("restore", """["Ўқувчи <1>"]""", Id2);
        agent.Hint(Id2);
        await Settle(agent, 60_000, session);
        Check.True(w.Sam.AdminSids.Contains(SidStudent) && agent.Inventory is { Demoted: null }, "Go o'tkazgan hisobni qaytaradi");
    }

    // --- MeshAgent ---

    private static void Mesh()
    {
        const long minute = 60_000;
        var r = new MeshRecovery();
        Check.True(!r.Observe(0, false) && !r.Observe(3 * minute, false), "4 daqiqadan oldin tegilmaydi");
        Check.True(!r.Observe(210_000, null) && !r.Observe(4 * minute, false) && !r.Observe(7 * minute, false), "hub bilmasa uzluksizlik uziladi");
        Check.True(r.Observe(8 * minute, false), "4 daqiqa uzluksiz oflayn: qayta ishga tushirish");
        var at = 8 * minute;
        foreach (var wait in new long[] { 5, 10, 20, 40, 60, 60 })
        {
            Check.True(!r.Observe(at + wait * minute - 1_000, false), $"{wait} daqiqadan oldin emas");
            at += wait * minute;
            Check.True(r.Observe(at, false), $"{wait} daqiqadan keyin yana");
        }
        r.Observe(at + minute, true);
        r.Observe(at + 2 * minute, false);
        Check.True(r.Observe(at + 6 * minute, false), "agent qaytgach yana 4 daqiqadan boshlanadi");
    }

    // --- Hub yo'llari ---

    private static async Task HubPaths()
    {
        var ca = TestCa.Create("duty-test");
        var status = 200;
        await using var server = new TestHub(ca.Issue("localhost"), r => r.Method == "PUT"
            ? new TestReply(status == 200 ? 204 : status, [])
            : r.Path.EndsWith(Sha, StringComparison.Ordinal) ? new TestReply(status, Content)
            : TestReply.Json(status, """{"action":null}"""));
        var dir = Temp();
        var seed = (byte[])[.. Convert.FromHexString("302e020100300506032b657004220420"), .. RandomNumberGenerator.GetBytes(32)];
        File.WriteAllText(Path.Combine(dir, "device.json"), $$"""{"hubOrigin":"{{server.Origin.GetLeftPart(UriPartial.Authority)}}","deviceId":"0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"}""");
        File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), ca.Pem);
        File.WriteAllText(Path.Combine(dir, "helper.key"), $"-----BEGIN PRIVATE KEY-----\n{Convert.ToBase64String(seed)}\n-----END PRIVATE KEY-----\n");
        using var hub = new HelperHub(dir, () => true, new FakeClock());

        async Task Sent(Func<Task> call, string method, string path, string body = "")
        {
            await call();
            var seen = server.Requests.Last();
            Check.True(seen.Method == method && seen.Path == path && Encoding.UTF8.GetString(seen.Body) == body && seen.Headers["x-ns-signer"] == "helper", $"{method} {path}");
        }
        await Sent(async () => Check.True(SoftwareAction.Parse(await hub.SoftwareActionAsync()) == null, "amal yo'q"), "GET", "/api/v1/device/helper/software-action");
        await Sent(() => hub.SoftwareResultAsync(Id, Utf8("""{"outcome":"done"}""")), "PUT", $"/api/v1/device/helper/software-action/{Id}/result", """{"outcome":"done"}""");
        var file = Path.Combine(dir, "package");
        await Sent(() => hub.DownloadAsync(Sha, file, Content.Length, default), "GET", $"/api/v1/device/helper/packages/{Sha}");
        Check.True(File.ReadAllBytes(file).SequenceEqual(Content), "paket yuklandi");
        await Check.ThrowsAsync<InvalidDataException>(() => hub.DownloadAsync(Sha, file + "2", Content.Length - 1, default), "e'lon qilingandan katta paket uziladi");
        Check.True(!File.Exists(file + "2"), "yarim fayl qolmaydi");
        await Sent(() => hub.AccountActionAsync(), "GET", "/api/v1/device/helper/account-action");
        await Sent(() => hub.AccountResultAsync(Id, Utf8("""{"results":[]}""")), "PUT", $"/api/v1/device/helper/account-action/{Id}/result", """{"results":[]}""");
        await Sent(() => hub.AppsAsync(Utf8("""{"apps":[]}""")), "PUT", "/api/v1/device/helper/apps", """{"apps":[]}""");
        var count = server.Requests.Count;
        await Check.ThrowsAsync<ArgumentException>(() => hub.DownloadAsync("../lock-state", file + "3", 1, default), "yaroqsiz sha yo'lga qo'shilmaydi");
        await Check.ThrowsAsync<ArgumentException>(() => hub.SoftwareResultAsync("../status", []), "yaroqsiz ID yo'lga qo'shilmaydi");
        await Check.ThrowsAsync<ArgumentException>(() => hub.AccountResultAsync("a/../x", []), "yaroqsiz ID (hisob)");
        Check.Eq(server.Requests.Count, count, "so'rov yuborilmadi");
        status = 403;
        var rejected = await Check.ThrowsAsync<HubException>(() => hub.SoftwareResultAsync(Id, []), "403 xato");
        Check.True(HubReports.Rejected(rejected), "403: rad etish");
    }
}

internal sealed class FakeInstaller : IInstaller
{
    public string SignerThumbprint = string.Concat(Enumerable.Repeat("a1", 20));
    public Exception? SignError;
    public int Exit;
    public Func<CancellationToken, Task<int>>? Run;
    public Action? OnSign;
    public List<string> Runs { get; } = [];
    public List<string> Verified { get; } = [];

    public string Signer(FileStream package, string path)
    {
        // Tekshirilayotgan oqim va yo'l — bitta fayl.
        Check.True(package.Name == path && package.CanRead && package.Position == 0, "imzo SHA-256 hisoblangan ochiq fayldan, boshidan tekshiriladi");
        Verified.Add(Path.GetFileName(path));
        OnSign?.Invoke();
        return SignError != null ? throw SignError : SignerThumbprint;
    }

    public async Task<int> RunAsync(bool uninstall, string path, CancellationToken ct)
    {
        Runs.Add($"{(uninstall ? "uninstall" : "install")} {Path.GetFileName(path)}");
        if (!File.Exists(path)) throw new FileNotFoundException(path);
        return Run != null ? await Run(ct) : Exit;
    }
}

internal sealed class FakeSoftwareHub : ISoftwareHub
{
    public byte[] Action = """{"action":null}"""u8.ToArray();
    public byte[] Package = "msi baytlari"u8.ToArray();
    public Func<Task<byte[]>>? Fetch;
    public Exception? DownloadError, ReportError;
    public int Fetches, Downloads;
    public List<string> Reports { get; } = [];

    public Task<byte[]> SoftwareActionAsync()
    {
        Fetches++;
        return Fetch?.Invoke() ?? Task.FromResult(Action);
    }

    public Task DownloadAsync(string sha256, string file, long size, CancellationToken ct)
    {
        Downloads++;
        if (DownloadError != null) return Task.FromException(DownloadError);
        if (Package.Length > size) return Task.FromException(new InvalidDataException("file is larger than declared"));
        File.WriteAllBytes(file, Package);
        return Task.CompletedTask;
    }

    public Task SoftwareResultAsync(string id, byte[] body)
    {
        if (ReportError != null) return Task.FromException(ReportError);
        Reports.Add($"{id} {Encoding.UTF8.GetString(body)}");
        return Task.CompletedTask;
    }
}

internal sealed class FakeAccountHub : IAccountHub
{
    public byte[] Action = """{"action":null}"""u8.ToArray();
    public Exception? FetchError, ReportError;
    public int Fetches, ReportAttempts;
    public List<string> Reports { get; } = [];

    public Task<byte[]> AccountActionAsync()
    {
        Fetches++;
        return FetchError != null ? Task.FromException<byte[]>(FetchError) : Task.FromResult(Action);
    }

    public Task AccountResultAsync(string id, byte[] body)
    {
        ReportAttempts++;
        if (ReportError != null) return Task.FromException(ReportError);
        Reports.Add($"{id} {Encoding.UTF8.GetString(body)}");
        return Task.CompletedTask;
    }
}

// Go `world`: hisoblar, Administrators a'zoligi va chaqiruvlar tartibi (o'zgartirishlar va jurnal saqlash).
internal sealed class FakeSam(IEnumerable<AdminMember> admins, params AdminMember[] others) : IAccountSystem
{
    public List<AdminMember> Users = [.. admins, .. others];
    public readonly HashSet<string> AdminSids = [.. admins.Select(a => a.Sid)];
    public readonly List<string> Calls = [];
    public Exception? AdminsError, LookupError, AddUserError, AddAdminError, RemoveError, SaveError, ConsoleError;
    public Action? OnAddUser, OnSave;
    private byte[]? _saved;

    internal AccountJournal Journal() => new(_saved, bytes =>
    {
        Calls.Add("save");
        if (SaveError != null) throw SaveError;
        _saved = bytes;
        OnSave?.Invoke();
    });

    public void Untouched() => Check.True(Calls.All(c => c == "save"), $"hisob o'zgartirilmadi ({string.Join(", ", Calls)})");

    public IReadOnlyList<AdminMember> Admins() => AdminsError != null ? throw AdminsError : Users.Where(u => AdminSids.Contains(u.Sid)).ToList();

    // Windows kabi registrga sezgir emas.
    public AdminMember? Lookup(string name) => LookupError != null ? throw LookupError
        : Users.FirstOrDefault(u => string.Equals(u.Name, name, StringComparison.OrdinalIgnoreCase) || string.Equals(u.Name, @"DOM\" + name, StringComparison.OrdinalIgnoreCase));

    public void AddUser(string sid)
    {
        Calls.Add($"AddUser {sid}");
        OnAddUser?.Invoke();
        if (AddUserError != null) throw AddUserError;
    }

    public void AddAdmin(string sid)
    {
        Calls.Add($"AddAdmin {sid}");
        if (AddAdminError != null) throw AddAdminError;
        AdminSids.Add(sid);
    }

    public void RemoveAdmin(string sid)
    {
        Calls.Add($"RemoveAdmin {sid}");
        if (RemoveError != null) throw RemoveError;
        AdminSids.Remove(sid);
    }

    public ConsoleUser Console(uint session) => ConsoleError != null ? throw ConsoleError : new("S-1-5-21-1-2-3-1001", "student", false);

    public (bool DomainJoined, string Edition, int Build) Host() => (false, "Professional", 19045);
}
