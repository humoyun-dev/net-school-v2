using System.Text;
using NetSchool.Device;
using NetSchool.Setup;

// Task 17: bir qadamli o'rnatish (Companion `setup.test.ts`, ADR 0031) va Setup.exe'ning sof qismi.
internal static class SetupChecks
{
    private const string Nse = EnrollChecks.Nse;

    public static async Task RunAsync()
    {
        await Flow();
        await Failures();
        await Binding();
        await OldMeshAgent();
        await Downloads();
        await Retries();
        await Repair();
        await Naming();
        ServiceArguments();
        await Replace();
        Options();
    }

    private sealed class FakeSystem : ISetupSystem
    {
        public required string StagingRoot { get; init; }
        public required List<string> Calls { get; init; }
        public bool Admin = true, Legacy, MeshInstalled;
        public Exception? Trust, Service, Install;
        public List<TimeSpan> Sleeps = [];
        public string? Trusted, Installed;

        public bool IsAdmin() => Admin;
        public bool LegacyStackPresent() => Legacy;
        public bool RootTrusted = true, DriveChanged;
        public string? DriveProblem;
        public Exception? Removal;
        public bool LegacyEnrollmentUsable() => RootTrusted;
        private string Pending => Path.Combine(StagingRoot, "..", "enroll");
        public EnrollmentStore PendingStore() =>
            new(Path.Combine(Pending, "companion"), Path.Combine(Pending, "helper"), path => Directory.CreateDirectory(path));
        public void DropPendingStore() { if (Directory.Exists(Pending)) Directory.Delete(Pending, true); }
        public Task RemoveLegacyAsync()
        {
            Calls.Add("remove legacy");
            if (Removal is { } error) return Task.FromException(error);
            Legacy = false;
            return Task.CompletedTask;
        }
        public (bool Changed, string? Problem) UseRecordingDrive(string drive)
        {
            Calls.Add($"drive {drive}");
            return (DriveChanged, DriveProblem);
        }
        public Exception? RootError;
        public Action? OnSecureRoot;
        public void SecureDataRoot()
        {
            Calls.Add("root");
            if (RootError is { } error) throw error;
            OnSecureRoot?.Invoke();
        }
        public Task TrustCaAsync(string pem)
        {
            Calls.Add("trustCa");
            Trusted = pem;
            return Trust is { } error ? Task.FromException(error) : Task.CompletedTask;
        }
        public Task EnsureServiceAsync(bool restart)
        {
            Calls.Add(restart ? "service restart" : "service");
            return Service is { } error ? Task.FromException(error) : Task.CompletedTask;
        }
        public bool MeshAgentInstalled() => MeshInstalled;
        public string[]? MeshIdentity;
        public string[]? MeshAgentIdentity() => MeshIdentity;
        public string MeshStateFile => Path.Combine(StagingRoot, "..", "meshagent-state");
        public string State => File.Exists(MeshStateFile) ? File.ReadAllText(MeshStateFile) : "yo'q";
        public Action? OnDelay;
        public string? Renamed;
        public Exception? Rename;
        public string? PendingName() => Renamed;
        public void RenameComputer(string name)
        {
            Calls.Add($"rename {name}");
            if (Rename is { } error) throw error;
            Renamed = name;
        }
        public Task InstallMeshAgentAsync(string path)
        {
            Calls.Add("install");
            Installed = File.ReadAllText(path);
            if (Install is { } error) return Task.FromException(error);
            MeshInstalled = true;
            return Task.CompletedTask;
        }
        public Task DelayAsync(TimeSpan delay)
        {
            Sleeps.Add(delay);
            OnDelay?.Invoke();
            return Task.CompletedTask;
        }
    }

    // Stub hub + vaqtinchalik mashina katalogi + soxta Windows.
    private sealed class Rig : IAsyncDisposable
    {
        public readonly EnrollChecks.Root Root = new();
        public readonly EnrollChecks.Hub Hub = new();
        public readonly List<string> Calls = [];
        public readonly List<string> Out = [], Err = [];
        public readonly FakeSystem System;
        public readonly string CaFile;
        // Yo'l -> javoblar navbati (oxirgisi takrorlanadi).
        public Func<TestReply> Bind = () => TestReply.Json(200, """{"meshNodeId":"node"}""");
        public Func<TestReply> Agent = () => new TestReply(200, Encoding.ASCII.GetBytes("MZ-agent"));
        public Func<TestReply>? Heartbeat;

        public Rig()
        {
            var staging = Directory.CreateDirectory(Path.Combine(Root.Dir, "staging")).FullName;
            System = new FakeSystem { StagingRoot = staging, Calls = Calls };
            CaFile = Path.Combine(staging, "hub-ca.pem");
            File.WriteAllText(CaFile, Hub.Ca.Pem);
            Hub.Reply = request =>
            {
                var path = request.Path.Split('?')[0];
                if (path == "/api/v1/enrollments/claim") { Calls.Add("claim"); return null; }
                if (path == "/api/v1/healthz") return TestReply.Json(200, "{}");
                if (path == "/api/v1/device/heartbeat") { Calls.Add("heartbeat"); return Heartbeat?.Invoke(); }
                if (path == "/api/v1/device/mesh-agent") { Calls.Add($"download {request.Path.Split('?')[1]}"); return Agent(); }
                if (path == "/api/v1/device/mesh-binding/auto") { Calls.Add("bind"); return Bind(); }
                return null;
            };
        }

        public Task<int> Run(string? token = Nse, bool ca = true, bool force = false, bool noMesh = false, bool quiet = false, string? hub = null, bool replace = false, string? drive = null, string? name = null)
        {
            var args = new SetupArgs(hub ?? Hub.Origin, ca ? CaFile : null, noMesh, quiet, force) { ReplaceLegacy = replace, Recordings = drive, Name = name };
            return Setup.RunAsync(args, token, System, Root.Store, EnrollChecks.Guid1, Out.Add, Err.Add);
        }

        public string Errors => string.Join('\n', Err);
        public int Count(string call) => Calls.Count(c => c == call);
        public string[] Leftovers => Directory.GetDirectories(System.StagingRoot);

        public async ValueTask DisposeAsync()
        {
            Check.True(!Out.Concat(Err).Any(line => line.Contains("nse_") || line.Contains("nsk_")), "token hech qaysi chiqishda yo'q");
            await Hub.DisposeAsync();
            Root.Dispose();
        }
    }

    private static async Task Flow()
    {
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(), 0, "to'liq yo'l: 0");
            Check.Eq(string.Join(", ", rig.Calls), $"root, trustCa, claim, service restart, download arch={Enrollment.Arch}, install, bind", "qadamlar tartibi");
            Check.True(rig.Err.Count == 0 && rig.System.Trusted == rig.Hub.Ca.Pem && rig.System.Installed == "MZ-agent", "CA aynan o'qilgan matn; agent o'rnatiladi");
            Check.Eq(rig.Leftovers.Length, 0, "yuklangan MeshAgent o'chiriladi");

            // Ikkinchi ishga tushirish: claim yo'q, MeshAgent qayta yuklanmaydi, xizmat qayta ishga tushirilmaydi.
            rig.Calls.Clear();
            Check.Eq(await rig.Run(token: null, ca: false), 0, "ikkinchi marta: token kerak emas, 0");
            Check.Eq(string.Join(", ", rig.Calls), "root, heartbeat, service, bind", "ikkinchi marta: saqlangan kalit tekshiriladi, o'tkazib yuboriladi");
        }
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(ca: false, noMesh: true, quiet: true), 3, "--ca'siz sinov CA'siga ishonilmaydi (3)");
            Check.True(rig.System.Trusted == null, "--ca'siz sertifikat qo'shilmaydi");
        }
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(noMesh: true, quiet: true), 0, "--no-meshagent: 0");
            Check.Eq(string.Join(", ", rig.Calls), "root, trustCa, claim, service restart", "--no-meshagent: xizmat o'rnatiladi, agent va bog'lash yo'q");
            Check.Eq(rig.Out.Count, 0, "--quiet: oddiy chiqish yo'q");
        }
        await using (var rig = new Rig())
        {
            rig.System.Admin = false;
            Check.Eq(await rig.Run(), 2, "administrator emas: 2");
            Check.Eq(rig.Calls.Count, 0, "hech narsa bajarilmaydi");
        }
        await using (var rig = new Rig())
        {
            // O'quvchi oldindan yaratgan katalogdagi soxta profil "ro'yxatdan o'tgan" deb olinmaydi: katalog avval chetga olinadi.
            Directory.CreateDirectory(rig.Root.Companion);
            File.WriteAllText(Path.Combine(rig.Root.Companion, "device.json"), "{}");
            rig.System.OnSecureRoot = () => { if (Directory.Exists(rig.Root.Companion) && rig.Count("claim") == 0) Directory.Delete(rig.Root.Companion, true); };
            Check.Eq(await rig.Run(noMesh: true), 0, "soxta profil o'rnatishni to'smaydi");
            Check.Eq(string.Join(", ", rig.Calls), "root, trustCa, claim, service restart", "katalog hamma o'qishdan oldin himoyalanadi");
        }
        await using (var rig = new Rig())
        {
            rig.System.RootError = new UnauthorizedAccessException("chetga olinmadi");
            Check.Eq(await rig.Run(), 6, "katalog himoyalanmadi: 6");
            Check.True(rig.Errors.Contains("chetga olinmadi") && string.Join(", ", rig.Calls) == "root", "claim va sertifikat yo'q");
        }
        await using (var rig = new Rig())
        {
            rig.System.Legacy = true;
            Check.Eq(await rig.Run(), 6, "Go helper / Electron bor: 6");
            Check.True(rig.Calls.Count == 0 && !Directory.Exists(rig.Root.Companion) && !Directory.Exists(rig.Root.Helper), "mashina kataloglariga tegilmaydi");
        }
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(token: null), 2, "ro'yxatdan o'tmagan va token yo'q: 2");
            Check.True(rig.Count("claim") == 0 && rig.Count("trustCa") == 0, "claim yo'q");
            await rig.Run(noMesh: true);
            rig.Calls.Clear();
            rig.Err.Clear();
            Check.Eq(await rig.Run(token: null, force: true), 2, "--force token'siz: 2");
            Check.True(rig.Errors.Contains("--force") && rig.Count("claim") == 0, "--force xabari");
            rig.Hub.Device = Guid.NewGuid();
            Check.Eq(await rig.Run(force: true, noMesh: true), 0, "--force: qayta ro'yxatdan o'tadi");
            Check.Eq(string.Join(", ", rig.Calls), "root, root, trustCa, claim, service restart", "--force: claim va xizmat qayta ishga tushadi");
            Check.Eq(rig.Root.Store.Load()!.DeviceId, rig.Hub.Device, "--force: yangi identitet");
        }
        await using (var rig = new Rig())
        {
            await rig.Run(noMesh: true);
            rig.Err.Clear();
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, hub: rig.Hub.Origin + "/"), 0, "saqlangan hub bilan bir xil");
            Check.Eq(rig.Err.Count, 0, "oxiridagi / farq emas");
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, hub: "https://other.school.lan"), 0, "boshqa --hub: saqlangani ishlatiladi");
            Check.True(rig.Errors.Contains(rig.Hub.Origin) && rig.Errors.Contains("--force"), "ogohlantirish");
        }
    }

    private static async Task Failures()
    {
        await using (var rig = new Rig())
        {
            await rig.Run(noMesh: true);
            rig.Calls.Clear();
            rig.Heartbeat = () => EnrollChecks.Envelope(401, "unauthenticated");
            Check.Eq(await rig.Run(token: null), 4, "hub qurilmani tanimaydi: 4");
            Check.True(rig.Errors.Contains("--force") && rig.Calls.All(c => c is "root" or "trustCa" or "heartbeat"), "xizmat va MeshAgent'ga o'tilmaydi");
            rig.Heartbeat = () => EnrollChecks.Envelope(503, "upstream_unavailable");
            rig.Err.Clear();
            Check.Eq(await rig.Run(token: null, noMesh: true), 0, "tekshirib bo'lmadi: ogohlantirish va davom");
            Check.True(rig.Errors.Contains("tekshirib bo"), "ogohlantirish matni");
            // helper.key yo'q: qayta yozib bo'lmaydi (Go helper uninstall'idan keyingi holat).
            File.Delete(Path.Combine(rig.Root.Helper, "helper.key"));
            rig.Calls.Clear();
            Check.Eq(await rig.Run(token: null), 6, "helper.key yo'q: 6");
            Check.True(rig.Errors.Contains("--force") && !rig.Calls.Any(c => c.StartsWith("download", StringComparison.Ordinal) || c == "bind"), "6 dan keyin MeshAgent yo'q");
        }
        await using (var rig = new Rig())
        {
            // Yarmida uzilgan: ro'yxatdan o'tdi, xizmat o'rnatilmadi; qayta ishga tushirish token'siz tugatadi.
            rig.System.Service = new InvalidOperationException("sc.exe 5");
            Check.Eq(await rig.Run(), 6, "xizmat o'rnatilmadi: 6");
            Check.True(rig.Errors.Contains("sc.exe 5") && rig.Calls[^1] == "service restart", "sabab aytiladi, keyingi qadam yo'q");
            rig.System.Service = null;
            rig.Calls.Clear();
            Check.Eq(await rig.Run(token: null), 0, "qayta ishga tushirish: 0");
            Check.True(rig.Count("claim") == 0 && rig.Count("service") == 1 && rig.Count("bind") == 1, "claim takrorlanmaydi, qolgan qadamlar bajariladi");
        }
        await using (var rig = new Rig())
        {
            rig.System.Trust = new IOException("certutil 1");
            Check.Eq(await rig.Run(), 3, "--ca qo'shilmadi: 3");
            Check.True(rig.Count("claim") == 0 && rig.Errors.Contains(rig.CaFile), "claim'dan oldin to'xtaydi");
            rig.System.Trust = null;
            rig.Calls.Clear();
            File.WriteAllText(rig.CaFile, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
            Check.Eq(await rig.Run(), 3, "sertifikat bo'lmagan --ca: 3");
            Check.True(!rig.Calls.Contains("trustCa") && rig.Count("claim") == 0, "ishonchli ildizga qo'shilmaydi");
        }
        await using (var rig = new Rig())
        {
            rig.Hub.Reply = _ => EnrollChecks.Envelope(401, "unauthenticated");
            Check.Eq(await rig.Run(), 4, "rad etilgan token: 4");
            Check.True(rig.Errors.Contains("--force") && !rig.Calls.Any(c => c.StartsWith("service", StringComparison.Ordinal)), "xizmatga o'tilmaydi");
        }
    }

    private static async Task Binding()
    {
        static Func<TestReply> Sequence(params TestReply[] replies)
        {
            var i = 0;
            return () => replies[Math.Min(i++, replies.Length - 1)];
        }
        var bound = TestReply.Json(200, """{"meshNodeId":"node"}""");
        async Task<(int Code, Rig Rig)> Run(Func<TestReply> bind)
        {
            var rig = new Rig { Bind = bind };
            rig.System.MeshInstalled = true;
            return (await rig.Run(), rig);
        }

        var (code, rig) = await Run(Sequence(EnrollChecks.Envelope(503, "upstream_unavailable"), EnrollChecks.Envelope(429, "rate_limited"), bound));
        Check.True(code == 0 && rig.System.Sleeps.Count == 2 && !rig.Calls.Any(c => c.StartsWith("download", StringComparison.Ordinal)), "vaqtinchalik xato qayta uriniladi; o'rnatilgan agent yuklanmaydi");
        await rig.DisposeAsync();
        (code, rig) = await Run(() => EnrollChecks.Envelope(503, "upstream_unavailable"));
        Check.True(code == 3 && rig.Count("bind") == Setup.BindAttempts, "oxirigacha yetib bo'lmadi: 3");
        await rig.DisposeAsync();
        (code, rig) = await Run(() => EnrollChecks.Envelope(409, "conflict", "mesh_node_not_found"));
        Check.True(code == 1 && rig.Count("bind") == 12 && rig.System.Sleeps.Count == 11 && rig.System.Sleeps.All(s => s == TimeSpan.FromSeconds(10)) &&
            rig.Errors.Contains("hubda ko'rinmadi") && rig.System.State == MeshState.Pending, "12 x not_found: 1, 11 marta 10 s, keyin xizmat davom ettiradi");
        await rig.DisposeAsync();
        (code, rig) = await Run(Sequence(EnrollChecks.Envelope(409, "conflict", "mesh_node_not_found"), bound));
        Check.True(code == 0 && rig.System.Sleeps.Count == 1, "not_found, keyin bog'landi");
        await rig.DisposeAsync();
        foreach (var reason in new[] { "mesh_node_ambiguous", "device_bound_elsewhere", "something_else" })
        {
            (code, rig) = await Run(() => EnrollChecks.Envelope(409, "conflict", reason));
            Check.True(code == 1 && rig.Count("bind") == 1 && rig.System.Sleeps.Count == 0, $"{reason}: darhol 1");
            await rig.DisposeAsync();
        }
    }

    // Kompyuterda oldingi hubning agenti turibdi.
    private static async Task OldMeshAgent()
    {
        string[] old = ["MeshID=0xA1", "ServerID=AAAA"];
        foreach (var (server, agent, installs, text) in new (string[]?, string, int, string)[]
        {
            (old, "MZ\r\nMeshID=0xA1\r\nServerID=BBBB\r\n", 1, "boshqa hubniki: almashtiriladi"),
            (old, "MZ\r\nMeshID=0xB2\r\nServerID=AAAA\r\n", 1, "shu hubdagi boshqa binoniki: almashtiriladi"),
            (old, "MZ\r\nMeshID=0xA1\r\nServerID=AAAA\r\n", 0, "shu hub va binoniki: tegilmaydi"),
            (null, "MZ\r\nMeshID=0xB2\r\nServerID=BBBB\r\n", 0, "begona agent: tegilmaydi"),
        })
        {
            var binds = 0;
            await using var rig = new Rig { Agent = () => new TestReply(200, Encoding.ASCII.GetBytes(agent)) };
            rig.Bind = () => ++binds < 3 ? EnrollChecks.Envelope(409, "conflict", "mesh_node_not_found") : TestReply.Json(200, "{\"meshNodeId\":\"node\"}");
            (rig.System.MeshInstalled, rig.System.MeshIdentity) = (true, server);
            Check.Eq(await rig.Run(), 0, text);
            Check.True(rig.Count("install") == installs && rig.Calls.Count(c => c.StartsWith("download", StringComparison.Ordinal)) == (server == null ? 0 : 1) && rig.Leftovers.Length == 0, text);
        }
    }

    private static async Task Downloads()
    {
        foreach (var (reply, expected, text) in new (TestReply, int, string)[]
        {
            (EnrollChecks.Envelope(503, "upstream_unavailable"), 3, "ulanib"),
            (EnrollChecks.Envelope(429, "rate_limited"), 3, "hub band"),
            (EnrollChecks.Envelope(409, "conflict", "mesh_domain_required"), 5, "MeshAgent bera olmaydi"),
            (EnrollChecks.Envelope(409, "conflict", "mesh_domain_unsupported"), 5, "qo'lda o'rnating"),
            (EnrollChecks.Envelope(409, "capability_unavailable"), 5, "MeshCentral sozlanmagan"),
            (EnrollChecks.Envelope(404, "not_found"), 5, "404"),
        })
        {
            await using var rig = new Rig { Agent = () => reply };
            var code = await rig.Run();
            Check.True(code == expected && rig.Errors.Contains(text) && rig.Count("bind") == 0 && rig.Leftovers.Length == 0, $"yuklash {reply.Status} {text}: {expected} ({code})");
        }
        await using (var rig = new Rig())
        {
            // Oldingi uzilgan urinishdan qolgan papka tozalanadi.
            Directory.CreateDirectory(Path.Combine(rig.System.StagingRoot, "meshagent-stale"));
            rig.System.Install = new IOException("boom");
            Check.Eq(await rig.Run(), 5, "o'rnatilmadi: 5");
            Check.True(rig.Count("bind") == 0 && rig.Leftovers.Length == 0, "vaqtinchalik fayl baribir o'chiriladi");
        }
    }

    // Setup vaqtinchalik xatolarni o'zi yengadi, qolganini xizmatga qoldiradi.
    private static async Task Retries()
    {
        await using (var rig = new Rig())
        {
            var (reply, claims) = (rig.Hub.Reply, 0);
            rig.Hub.Reply = request => request.Path == "/api/v1/enrollments/claim" && ++claims < 3 ? EnrollChecks.Envelope(503, "upstream_unavailable") : reply!(request);
            Check.Eq(await rig.Run(), 0, "hub ikki marta javob bermadi: uchinchisida ulanadi");
            Check.True(claims == 3 && rig.System.State == MeshState.Done, "uch urinish, MeshAgent tugadi");
            (claims, rig.Hub.Device) = (-100, Guid.NewGuid());
            Check.True(await rig.Run(force: true) == 3 && claims == -97, "hub umuman javob bermasa: 3 urinishdan keyin 3");
        }
        await using (var rig = new Rig())
        {
            Check.True(await rig.Run(ca: false) == 3 && rig.System.Sleeps.Count == 0, "sertifikat xatosi takrorlanmaydi");
        }
        await using (var rig = new Rig { Agent = () => EnrollChecks.Envelope(409, "conflict", "mesh_domain_required") })
        {
            Check.Eq(await rig.Run(), 5, "hub MeshAgent bermadi: 5");
            Check.True(rig.System.State == MeshState.Pending && rig.Errors.Contains("o'zi qayta urinib ko'radi"), "xizmat davom ettiradi");
            Check.Eq(await rig.Run(token: null, noMesh: true), 0, "--no-meshagent");
            Check.Eq(rig.System.State, MeshState.Skip, "administrator tanlovi: xizmat ham o'rnatmaydi");
        }
        await using (var rig = new Rig())
        {
            // Xizmat ayni damda MeshAgent o'rnatyapti.
            var busy = MeshState.TryOpen(rig.System.MeshStateFile);
            rig.System.OnDelay = () => { if (rig.System.Sleeps.Count == 3) busy!.Dispose(); };
            Check.True(await rig.Run() == 0 && rig.Count("install") == 1, "Setup xizmatni kutadi");
            busy = MeshState.TryOpen(rig.System.MeshStateFile);
            Check.True(await rig.Run(token: null) == 5 && rig.Count("install") == 1, "band bo'lib qolsa: 5, ikkinchi o'rnatish yo'q");
            busy!.Dispose();
        }
    }

    // Xizmat MeshAgent'ni o'zi tiklaydi: kompyuterga qayta borish kerak emas.
    private static async Task Repair()
    {
        await using var rig = new Rig();
        Check.Eq(await rig.Run(noMesh: true), 0, "ro'yxatdan o'tdi");
        File.Delete(rig.System.MeshStateFile);
        var clock = new FakeClock();
        var profile = rig.Root.Store.Load()!;
        using var client = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => new DeviceClock().WallMs));
        HubClient? hub = null;
        var log = new List<string>();
        var repair = new MeshRepair(new Running(), rig.System, () => rig.System.MeshStateFile, () => hub, clock, log.Add);
        async Task<string> After(long seconds)
        {
            rig.Calls.Clear();
            clock.Advance(seconds * 1000);
            Check.Eq(await repair.CheckAsync(), "running", "holat asl xizmatdan");
            return string.Join(", ", rig.Calls);
        }
        var download = $"download arch={Enrollment.Arch}";
        Check.Eq(await After(200), "", "hubga ulanmagan: tegilmaydi");
        hub = client;
        rig.Agent = () => EnrollChecks.Envelope(409, "conflict", "mesh_domain_required");
        Check.Eq(await After(0), download, "agent yo'q: hubdan so'raladi");
        Check.Eq(await After(600), "", "hub bermadi: 15 daqiqa kutiladi (soatiga 5 yuklash chegarasi)");
        rig.Agent = () => new TestReply(200, Encoding.ASCII.GetBytes("MZ-agent"));
        rig.Bind = () => EnrollChecks.Envelope(409, "conflict", "mesh_node_not_found");
        Check.Eq(await After(301), $"{download}, install, bind", "hub tuzaldi: o'rnatiladi");
        Check.Eq(rig.System.State, MeshState.Pending, "hali bog'lanmagan");
        rig.Bind = () => TestReply.Json(200, "{\"meshNodeId\":\"node\"}");
        Check.Eq(await After(16), "bind", "bog'lash takrorlanadi, qayta yuklanmaydi");
        Check.True(rig.System.State == MeshState.Done && rig.Leftovers.Length == 0, "tugadi");
        Check.Eq(await After(3600), "", "bog'langan yoki administrator ajratgan: tegilmaydi");

        rig.System.MeshInstalled = false;
        using (MeshState.TryOpen(rig.System.MeshStateFile)) Check.Eq(await After(3600), "", "Setup ishlayapti: tegilmaydi");
        Check.Eq(await After(3600), $"{download}, install, bind", "keyin o'chirib tashlangan agent: qaytariladi");

        // Kompyuter boshqa binoga ko'chdi, Setup solishtirishga ulgurmadi.
        File.WriteAllText(rig.System.MeshStateFile, MeshState.Pending);
        repair = new MeshRepair(new Running(), rig.System, () => rig.System.MeshStateFile, () => hub, clock, log.Add);
        rig.System.MeshIdentity = ["MeshID=0xA1", "ServerID=AAAA"];
        rig.Bind = () => EnrollChecks.Envelope(409, "conflict", "mesh_node_not_found");
        var agent = rig.Agent;
        rig.Agent = () => EnrollChecks.Envelope(503, "upstream_unavailable");
        Check.Eq(await After(200), $"bind, {download}", "almashtirib bo'lmadi");
        Check.Eq(await After(16), "bind", "bog'lash yuklashni kutmaydi");
        rig.Agent = agent;
        Check.Eq(await After(901), $"bind, {download}, install", "eski binoning agenti almashtiriladi");
        Check.Eq(await After(16), "bind", "bir marta");

        rig.System.MeshInstalled = false;
        File.WriteAllText(rig.System.MeshStateFile, MeshState.Skip);
        Check.Eq(await After(5 * 3600), "", "--no-meshagent: o'rnatilmaydi");
    }

    // Kompyuter nomi: hub yangi nomni darhol biladi, MeshAgent esa Windows qayta yongach o'rnatiladi (ungacha u eski nomni aytadi).
    private static async Task Naming()
    {
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(name: "LAB404-02"), 3010, "nom o'zgardi: qayta yoqish kerak");
            Check.Eq(string.Join(", ", rig.Calls), "root, trustCa, rename LAB404-02, claim, service restart", "avval nom, keyin kod; MeshAgent hozir o'rnatilmaydi");
            Check.True(rig.Hub.Claims[^1]["hostname"]!.GetValue<string>() == "LAB404-02" && rig.System.State == MeshState.Pending, "hub yangi nomni biladi, MeshAgent xizmatga qoladi");

            var clock = new FakeClock();
            var profile = rig.Root.Store.Load()!;
            using var client = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => new DeviceClock().WallMs));
            var repair = new MeshRepair(new Running(), rig.System, () => rig.System.MeshStateFile, () => client, clock, _ => { });
            rig.Calls.Clear();
            clock.Advance(200_000);
            await repair.CheckAsync();
            Check.Eq(rig.Calls.Count, 0, "qayta yonmaguncha xizmat ham o'rnatmaydi");
            rig.System.Renamed = null;
            clock.Advance(900_000);
            await repair.CheckAsync();
            Check.True(rig.Count("install") == 1 && rig.System.State == MeshState.Done, "qayta yongach o'zi o'rnatadi va bog'laydi");
        }
        await using (var rig = new Rig())
        {
            // Administrator nomni Windows'ning o'zida almashtirgan, `--name` berilmagan.
            rig.System.Renamed = "LAB404-05";
            Check.True(await rig.Run() == 3010 && rig.Hub.Claims[^1]["hostname"]!.GetValue<string>() == "LAB404-05", "hub qayta yongandan keyingi nomni oladi");
        }
        await using (var rig = new Rig())
        {
            rig.System.Rename = new IOException("domen");
            Check.True(await rig.Run(name: "LAB404-02") == 6 && rig.Count("claim") == 0 && rig.Errors.Contains("domen"), "nom o'zgarmadi: kod ishlatilmaydi");
        }
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(name: "LAB404-02", noMesh: true), 3010, "--no-meshagent bilan ham qayta yoqish kerak");
            rig.System.Legacy = true;
            rig.System.RootTrusted = false;
            rig.Calls.Clear();
            Check.Eq(await rig.Run(name: "LAB404-03", noMesh: true, replace: true), 3010, "eski NetSchool o'rniga ham nom bilan");
            Check.True(string.Join(", ", rig.Calls).StartsWith("trustCa, rename LAB404-03, claim, remove legacy"), "eskisi nom va kod qabul qilingach olinadi");
        }
    }

    private sealed class Running : NetSchool.Device.Helper.IMeshService
    {
        public Task<string> CheckAsync() => Task.FromResult("running");
        public Task RestartAsync() => Task.CompletedTask;
    }

    private static void ServiceArguments()
    {
        var ca = Path.GetFullPath("hub-ca.pem");
        var parsed = SetupArgs.Parse(["--hub", "https://hub", "--ca", ca, "--force", "--no-meshagent", "--quiet", "--token-stdin"], out var stdin);
        Check.True(parsed == new SetupArgs("https://hub", ca, true, true, true) && stdin, "xizmat setup argumentlari");
        Check.True(SetupArgs.Parse(["--hub", "https://hub"], out stdin) != null && !stdin, "faqat --hub");
        foreach (var args in new string[][] { [], ["--hub"], ["--hub", "http://hub"], ["--hub", "https://hub", "--ca", "hub-ca.pem"],
            ["--hub", "https://hub", "--token", Nse], ["--hub", "https://hub", Nse] })
            Check.True(SetupArgs.Parse(args, out _) == null, $"xizmat setup rad: {args.Length} argument");
    }

    // O'rnatuvchi oynasi eski NetSchool'ni almashtiradi: faqat hub javob berib, ro'yxatdan o'tish yoki kod bo'lgandagina.
    private static async Task Replace()
    {
        await using (var rig = new Rig())
        {
            rig.System.Legacy = true;
            Check.Eq(await rig.Run(noMesh: true, replace: true, drive: "D"), 0, "eski stek, kod bilan: almashtirildi");
            Check.Eq(string.Join(", ", rig.Calls), "trustCa, claim, remove legacy, root, trustCa, heartbeat, drive D, service restart", "avval kod qabul qilinadi, keyin eskisi olinadi");
            Check.True(rig.Root.Store.Exists && !rig.System.PendingStore().Exists, "ro'yxatdan o'tish asosiy joyga ko'chdi, vaqtinchasi o'chdi");

            rig.Calls.Clear();
            rig.System.Legacy = true;
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, replace: true), 0, "ro'yxatdan o'tgan eski stek: kod kerak emas");
            Check.Eq(string.Join(", ", rig.Calls), "heartbeat, remove legacy, root, heartbeat, service", "saqlangan identitet qoladi");

            rig.Calls.Clear();
            rig.System.Legacy = true;
            rig.Heartbeat = () => TestReply.Json(401, "{}");
            Check.Eq(await rig.Run(token: null, ca: false, replace: true), 4, "hub tanimaydi: 4");
            rig.Heartbeat = () => TestReply.Json(503, "{}");
            Check.Eq(await rig.Run(token: null, ca: false, replace: true), 3, "hub ishlamayapti: 3");
            rig.System.RootTrusted = false;
            Check.Eq(await rig.Run(token: null, ca: false, replace: true), 2, "katalog ishonchsiz va kod yo'q: 2");
            Check.Eq(await rig.Run(ca: false, replace: true), 3, "begona sertifikat: 3");
            var reply = rig.Hub.Reply;
            rig.Hub.Reply = request => request.Path == "/api/v1/enrollments/claim"
                ? TestReply.Json(401, """{"error":{"code":"unauthenticated","message":"token"}}""") : reply!(request);
            Check.Eq(await rig.Run(replace: true), 4, "kod rad etildi: 4");
            Check.True(!rig.System.PendingStore().Exists, "rad etilgan kod iz qoldirmaydi");
            rig.Hub.Reply = reply;
            Check.True(rig.System.Legacy && rig.Count("remove legacy") == 0 && rig.Count("root") == 0, "rad etilganda eski stekka ham, katalogga ham tegilmaydi");

            (rig.System.RootTrusted, rig.Heartbeat, rig.System.Removal) = (true, null, new IOException("band"));
            Check.Eq(await rig.Run(token: null, ca: false, replace: true), 6, "olib tashlab bo'lmadi: 6");
            Check.Eq(rig.Count("root"), 0, "yarim olib tashlangan stek ustiga o'rnatilmaydi");
        }
        await using (var rig = new Rig())
        {
            (rig.System.Legacy, rig.System.Removal) = (true, new IOException("band"));
            Check.Eq(await rig.Run(noMesh: true, replace: true), 6, "kod ishlatildi, eskisi o'chmadi");
            Check.True(!rig.Root.Store.Exists, "asosiy profilga hali tegilmagan");
            (rig.System.Legacy, rig.System.Removal) = (false, null);
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, replace: true), 0, "qayta urinishda yangi kod kerak emas");
            Check.Eq(rig.Count("claim"), 1, "kod bir marta ishlatiladi");
        }
        await using (var rig = new Rig())
        {
            (rig.System.Legacy, rig.System.Removal) = (true, new IOException("band"));
            Check.Eq(await rig.Run(noMesh: true, replace: true), 6, "kod ishlatildi, eskisi o'chmadi");
            rig.System.Removal = null;
            var revoked = true;
            rig.Heartbeat = () => revoked ? TestReply.Json(401, "{}") : TestReply.Json(200, "{}");
            var reply = rig.Hub.Reply;
            rig.Hub.Reply = request => { if (request.Path == "/api/v1/enrollments/claim") revoked = false; return reply!(request); };
            Check.Eq(await rig.Run(noMesh: true, replace: true), 0, "panelda chiqarilgan kutilayotgan identitet: yangi kod ishlatiladi");
            Check.Eq(rig.Count("claim"), 2, "yangi kod bilan qayta claim");
        }
        await using (var rig = new Rig())
        {
            Check.Eq(await rig.Run(noMesh: true), 0, "ro'yxatdan o'tgan");
            rig.System.Legacy = true;
            File.WriteAllText(rig.CaFile, "buzuq");
            rig.Calls.Clear();
            Check.Eq(await rig.Run(token: null, noMesh: true, replace: true), 3, "buzuq CA: 3");
            Check.True(rig.Count("remove legacy") == 0 && rig.Count("trustCa") == 0, "buzuq CA bilan eskisi o'chirilmaydi");
            rig.System.RootError = new IOException("band");
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, replace: true), 6, "olib tashlangach qadam yiqildi: 6");
            Check.Eq(rig.Calls[^1], "service", "yangi xizmat to'xtagan holda qolmaydi");
        }
        await using (var rig = new Rig())
        {
            (rig.System.DriveChanged, rig.System.DriveProblem) = (true, "ildiz ochiq");
            Check.Eq(await rig.Run(noMesh: true, drive: "D"), 0, "yozib bo'lmaydigan disk o'rnatishni to'xtatmaydi");
            Check.True(rig.Errors.Contains("ildiz ochiq") && rig.Errors.Contains("avvalgi joyda"), "sabab ko'rsatiladi");
            rig.Calls.Clear();
            Check.Eq(await rig.Run(token: null, ca: false, noMesh: true, drive: "C"), 0, "faqat disk almashdi");
            Check.True(rig.Calls.Contains("service restart"), "yangi disk uchun xizmat qayta ishga tushadi");
        }
    }

    private static void Options()
    {
        static SetupOptions? Parse(string[] args, string? env = null, bool student = true) => SetupOptions.Parse(args, env, student);
        Check.True(Parse([]) is { Unattended: false, VerifyOnly: false }, "argumentsiz: oynali o'rnatish");
        Check.True(Parse(["--verify-only"]) is { VerifyOnly: true }, "--verify-only");
        var full = Parse(["--hub", "https://hub", "--token", Nse, "--ca", "hub-ca.pem", "--force", "--no-meshagent", "--quiet"])!;
        Check.True(full is { Unattended: true, Token: Nse, Ca: "hub-ca.pem", Force: true, NoMeshAgent: true, Quiet: true }, "hamma bayroq");
        var window = full with { Recordings = "D", ReplaceLegacy = true, Name = "LAB404-02" };
        Check.True(SetupArgs.Parse(window.ServiceCommand("/pkg/hub-ca.pem").Arguments[1..], out var viaStdin) is { Recordings: "D", ReplaceLegacy: true, Name: "LAB404-02" } && viaStdin, "oyna tanlovi xizmatga yetadi");
        Check.True(Parse(["--hub", "https://hub", "--recordings", "C", "--replace-legacy"]) is { Recordings: "C", ReplaceLegacy: true }, "disk buyruq satrida ham");
        Check.True(Parse(["--hub", "https://hub", "--recordings", "E"]) == null && SetupArgs.Parse(["--hub", "https://hub", "--recordings", @"D:\x"], out _) == null, "faqat C yoki D");
        Check.True(Parse(["--hub", "https://hub", "--name", "LAB404-02"]) is { Name: "LAB404-02" }, "nom buyruq satrida ham");
        foreach (var good in new[] { "A", "PC1", "home-pc", "LAB404-02-ABCDE" }) Check.True(SetupOptions.ValidName(good), $"nom yaroqli: {good}");
        foreach (var bad in new[] { "", "404", "-PC", "PC-", "PC 1", "PC_1", "KOMPYUTER-NOMI-1", "o‘quv", "PC1\n" })
            Check.True(!SetupOptions.ValidName(bad) && Parse(["--hub", "https://hub", "--name", bad]) == null, $"nom yaroqsiz: {bad}");
        var file = Path.GetTempFileName();
        File.WriteAllText(file, "{\"hub\":\"https://hub\",\"token\":\"nsk_x\"}");
        Check.True(SetupOptions.ReadSettings(file) is ("https://hub", "nsk_x"), "panel bergan sozlama fayli");
        File.WriteAllText(file, "[1]");
        Check.True(SetupOptions.ReadSettings(file) == null && SetupOptions.ReadSettings(file + ".yoq") == null, "buzuq yoki yo'q fayl: qo'lda yoziladi");
        File.Delete(file);
        Check.Eq(Parse(["--hub", "https://hub"], " nsk_env ")!.Token, "nsk_env", "token muhitdan, bo'sh joylarsiz");
        Check.Eq(Parse(["--hub", "https://hub", "--token", Nse], "nsk_env")!.Token, Nse, "--token ustun");
        Check.True(Parse(["--hub", "https://hub"], " ")!.Token == null, "bo'sh token yo'q hisoblanadi");
        foreach (var args in new string[][]
        {
            ["--quiet"], ["--token", Nse], ["--force"], ["--verify-only", "--quiet"], ["--hub"], ["--hub", "http://hub"],
            ["--hub", "https://hub", "--token"], ["--hub", "https://hub", $"--token={Nse}"], ["--hub", "https://hub", Nse], ["--bogus"],
        })
            Check.True(Parse(args) == null, $"rad: {string.Join(' ', args.Select(a => a.Replace(Nse, "<token>")))}");
        Check.True(Parse(["--hub", "https://hub"], student: false) == null && Parse(["--verify-only"], student: false) != null, "o'qituvchi: faqat --verify-only");
        Check.True(!SetupOptions.Usage.Contains(Nse), "usage");

        var (arguments, stdin) = full.ServiceCommand(@"C:\pkg\hub-ca.pem");
        Check.Eq(string.Join(' ', arguments), @"setup --hub https://hub --token-stdin --ca C:\pkg\hub-ca.pem --force --no-meshagent --quiet", "xizmat argumentlari");
        Check.True(stdin == Nse && !arguments.Any(a => a.Contains(Nse)), "token faqat stdin orqali");
        (arguments, stdin) = Parse(["--hub", "https://hub"])!.ServiceCommand(null);
        Check.True(string.Join(' ', arguments) == "setup --hub https://hub" && stdin == null, "token'siz");

        var exe = Path.Combine("pkg", "hub-ca.pem");
        Check.True(SetupOptions.SameHub("https://10.0.0.5:8443/", "https://10.0.0.5:8443") && !SetupOptions.SameHub("https://10.0.0.6:8443", "https://10.0.0.5:8443") &&
            !SetupOptions.SameHub("", "") && !SetupOptions.SameHub(null, ""), "ichki sertifikat faqat o'z hubiga");
        Check.Eq(SetupOptions.ResolveCa("hub-ca.pem", "pkg", _ => true), Path.GetFullPath(exe), "nisbiy --ca: avval Setup papkasi");
        Check.Eq(SetupOptions.ResolveCa("hub-ca.pem", "pkg", p => p == Path.GetFullPath("hub-ca.pem")), Path.GetFullPath("hub-ca.pem"), "keyin joriy papka");
        var absolute = Path.GetFullPath("/etc/hub-ca.pem");
        Check.Eq(SetupOptions.ResolveCa(absolute, "pkg", _ => false), null, "topilmasa null");
        Check.Eq(SetupOptions.ResolveCa(absolute, "pkg", _ => true), absolute, "mutlaq yo'l o'zgarmaydi");

        Check.True(SetupOptions.ProfileBlocked(false).Contains("administrator sifatida ishga tushirish", StringComparison.OrdinalIgnoreCase) && !SetupOptions.ProfileBlocked(false).Contains("tasdiqlab bo‘lmadi", StringComparison.Ordinal),
            "huquqsiz Setup: administrator sifatida ishga tushirish so'raladi, profil ayblanmaydi");
        Check.True(SetupOptions.ProfileBlocked(true).Contains("profilini tasdiqlab bo‘lmadi", StringComparison.Ordinal), "administrator ko'rgan buzuq profil: avvalgi xabar");
        Check.Eq(SetupOptions.ExitCode(0, 0), 0, "0");
        Check.Eq(SetupOptions.ExitCode(3010, 0), 3010, "qayta yuklash kerak");
        Check.Eq(SetupOptions.ExitCode(3010, 4), 4, "setup xatosi ustun");
        Check.Eq(SetupOptions.ExitCode(0, 1), 1, "bog'lash qo'lda");
        Check.Eq(SetupOptions.ExitCode(0, 3010), 3010, "yangi nom: qayta yoqish kerak");

        const string image = @"C:\Program Files\NetSchool Student\Service\NetSchool.Service.exe";
        var command = $"\"{image}\" --student-service";
        Check.True(SetupOptions.ServiceRegistrationValid(0x10, 3, @"NT AUTHORITY\LocalService", command, image) &&
            SetupOptions.ServiceRegistrationValid(0x10, 2, "LocalSystem", command, image), "MSI qaydi va setup'dan keyingi qayd");
        Check.True(!SetupOptions.ServiceRegistrationValid(0x10, 2, @"NT AUTHORITY\LocalService", command, image) &&
            !SetupOptions.ServiceRegistrationValid(0x10, 3, "LocalSystem", command, image) &&
            !SetupOptions.ServiceRegistrationValid(0x20, 2, "LocalSystem", command, image) &&
            !SetupOptions.ServiceRegistrationValid(0x10, 2, @".\student", command, image) &&
            !SetupOptions.ServiceRegistrationValid(0x10, 2, "LocalSystem", command + " x", image) &&
            !SetupOptions.ServiceRegistrationValid(0x10, 2, "LocalSystem", $"\"C:\\x.exe\" --student-service", image), "begona qayd rad etiladi");
    }
}
