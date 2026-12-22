using System.Buffers.Text;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device;
using NetSchool.Setup.Preflight;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Security;

// Task 17 (D08): ro'yxatdan o'tish. Companion `enroll.test.ts` va `machine-guid.test.ts` holatlari.
internal static class EnrollChecks
{
    internal const string Nse = "nse_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", Nsk = "nsk_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    internal const string Guid1 = "4c4c4544-0042-4210-8038-b4c04f4d3332";

    public static async Task RunAsync()
    {
        Pure();
        await Claim();
        await Refusals();
        await Rerun();
        await Cli();
    }

    // Vaqtinchalik `%ProgramData%\NetSchool` o'rni.
    internal sealed class Root : IDisposable
    {
        public string Dir { get; } = Directory.CreateTempSubdirectory("netschool-enroll-").FullName;
        public string Companion => Path.Combine(Dir, "companion");
        public string Helper => Path.Combine(Dir, "helper");
        public Func<string, Exception?>? Deny;
        public Action<string>? After;
        public EnrollmentStore Store => new(Companion, Helper, path =>
        {
            if (Deny?.Invoke(path) is { } error) throw error;
            Directory.CreateDirectory(path);
            After?.Invoke(path);
        });
        public void Dispose() => Directory.Delete(Dir, true);
    }

    // Claim'ni qabul qiladigan stub hub; `Reply` bilan javob almashtiriladi.
    internal sealed class Hub : IAsyncDisposable
    {
        public TestCa Ca { get; } = TestCa.Create("enroll");
        public TestHub Server { get; }
        public Func<TestRequest, TestReply?>? Reply;
        public string Origin => Server.Origin.GetLeftPart(UriPartial.Authority);
        public List<JsonObject> Claims => [.. Server.Requests.Where(r => r.Path == "/api/v1/enrollments/claim").Select(r => JsonNode.Parse(r.Body)!.AsObject())];
        public Guid Device = Guid.NewGuid(), Site = Guid.NewGuid();

        public Hub() => Server = new TestHub(Ca.Issue("localhost"), request => Reply?.Invoke(request) ?? Default(request));

        private TestReply Default(TestRequest request) => request.Path switch
        {
            "/api/v1/enrollments/claim" => TestReply.Json(201, $$"""{"deviceId":"{{Device}}","siteId":"{{Site}}","heartbeatIntervalSeconds":10}"""),
            "/api/v1/device/heartbeat" => TestReply.Json(200, """{"heartbeatIntervalSeconds":10}"""),
            _ => TestReply.Json(404, """{"error":{"code":"not_found","message":"x"}}"""),
        };

        public EnrollRequest Request(string token, bool force = false, string? machineId = null) =>
            new(Origin, token, Ca.Pem, "pc 01 (lab)", "x64", machineId, force);

        public ValueTask DisposeAsync() => Server.DisposeAsync();
    }

    internal static TestReply Envelope(int status, string code, string? reason = null) =>
        TestReply.Json(status, JsonSerializer.Serialize(new { error = new { code, message = "m", reason } }));

    private static bool Proves(string publicKey, string proof, string token)
    {
        var verifier = new Ed25519Signer();
        verifier.Init(false, PublicKeyFactory.CreateKey(Base64Url.DecodeFromChars(publicKey)));
        verifier.BlockUpdate(Encoding.UTF8.GetBytes($"NSCLAIM1\n{token}\n{publicKey}"));
        return verifier.VerifySignature(Base64Url.DecodeFromChars(proof));
    }

    private static void Pure()
    {
        Check.Eq(Enrollment.SanitizeHostname("Humoyun's MacBook"), "Humoyun's-MacBook", "hostname: bo'sh joy");
        Check.Eq(Enrollment.SanitizeHostname(""), "unknown", "hostname: bo'sh");
        Check.Eq(Enrollment.SanitizeHostname(new string('x', 400)).Length, 253, "hostname: 253 belgi");
        Check.Eq(Enrollment.SanitizeHostname("pc-01.school.lan"), "pc-01.school.lan", "hostname: o'zgarmaydi");

        Check.Eq(Enrollment.MachineId(Guid1), Guid1, "MachineGuid o'qiladi");
        foreach (var bad in new[] { null, "", "not-a-guid", "{" + Guid1 + "}", Guid1 + "\n" })
            Check.True(Enrollment.MachineId(bad) == null, $"MachineGuid yaroqsiz: {bad ?? "null"}");

        var ca = TestCa.Create("pem").Pem;
        Enrollment.CheckCaPem(ca);
        Enrollment.CheckCaPem(ca + "\n" + ca);
        Enrollment.CheckCaPem(ca.ReplaceLineEndings("\r\n"));
        Check.True(true, "CA: bitta, ikkita va CRLF qabul qilinadi");
        var bad2 = new Dictionary<string, string>
        {
            ["empty"] = "",
            ["junkBefore"] = "junk\n" + ca,
            ["junkAfter"] = ca + "junk",
            ["header"] = ca.Replace("-----\n", "-----\nProc-Type: 4,ENCRYPTED\n\n"),
            ["key"] = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n",
            ["notX509"] = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            ["tooLarge"] = new string('x', (1 << 20) + 1),
            ["bom"] = "\uFEFF" + ca,
            ["noNewlineBeforeEnd"] = ca.Replace("\n-----END CERTIFICATE-----", "-----END CERTIFICATE-----"),
            ["glued"] = ca.TrimEnd() + ca,
            ["nbsp"] = ca + "\u00a0",
        };
        foreach (var (name, pem) in bad2) Check.Throws<FormatException>(() => Enrollment.CheckCaPem(pem), $"CA rad etiladi: {name}");
    }

    private static async Task Claim()
    {
        await using var hub = new Hub();
        using var root = new Root();
        var id = await Enrollment.EnrollAsync(hub.Request(Nse), root.Store);
        Check.Eq(id, hub.Device, "claim deviceId qaytaradi");

        var claim = hub.Claims.Single();
        var publicKey = claim["publicKey"]!.GetValue<string>();
        var helperKey = claim["helperPublicKey"]!.GetValue<string>();
        Check.True(publicKey != helperKey && Proves(publicKey, claim["proof"]!.GetValue<string>(), Nse) &&
            Proves(helperKey, claim["helperProof"]!.GetValue<string>(), Nse), "ikki kalit, ikki NSCLAIM1 proof");
        Check.Eq(claim["hostname"]!.GetValue<string>(), "pc-01-(lab)", "hostname tozalanadi");
        Check.Eq(claim["capabilities"]!["os"]!.GetValue<string>(), "windows", "capability hisoboti");
        Check.True(!claim.ContainsKey("platform") && !claim.ContainsKey("machineId"), "nse_: platform va machineId yo'q");
        Check.True(hub.Server.Requests.Single().Headers.Keys.All(h => !h.StartsWith("x-ns-", StringComparison.Ordinal)), "claim imzosiz");

        var profile = root.Store.Load()!;
        Check.True(profile.DeviceId == hub.Device && profile.SiteId == hub.Site && profile.PublicKey == publicKey && profile.CaPem == hub.Ca.Pem &&
            profile.HubOrigin == hub.Server.Origin, "profil saqlanadi va o'qiladi");
        Check.Eq(File.ReadAllText(Path.Combine(root.Helper, "device.json")),
            $"{{\n  \"hubOrigin\": \"{hub.Origin}\",\n  \"deviceId\": \"{hub.Device}\"\n}}\n", "helper device.json Go formatida");
        Check.Eq(DeviceKey.FromPem(File.ReadAllText(Path.Combine(root.Helper, "helper.key"))).PublicKey, helperKey, "helper.key claim'dagi kalit");
        Check.Eq(File.ReadAllText(Path.Combine(root.Helper, "hub-ca.pem")), hub.Ca.Pem, "helper CA");
        Check.True(Directory.GetDirectories(root.Dir).Select(Path.GetFileName).Order().SequenceEqual(["companion", "helper"]), "staging katalog qolmaydi");
        var inspected = CompanionProfile.Inspect(root.Companion);
        Check.True(inspected.State == ProfileState.Installed && inspected.DeviceId == hub.Device, "Setup preflight .NET profilini taniydi");

        // Xona tokeni: platform va MachineGuid bilan; MachineGuid yo'q bo'lsa hubga borilmaydi.
        using var room = new Root();
        var error = await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(hub.Request(Nsk), room.Store), "nsk_ MachineGuid'siz rad");
        Check.True(error.ExitCode == 2 && error.Message.Contains("MachineGuid") && hub.Claims.Count == 1, "nsk_: token sarflanmaydi (2)");
        await Enrollment.EnrollAsync(hub.Request(Nsk, machineId: Guid1), room.Store);
        Check.True(hub.Claims[^1]["platform"]!.GetValue<string>() == "windows" && hub.Claims[^1]["machineId"]!.GetValue<string>() == Guid1, "nsk_: platform=windows va machineId");
    }

    private static async Task Refusals()
    {
        await using var hub = new Hub();
        async Task<EnrollException> Fails(Func<TestRequest, TestReply?>? reply, EnrollRequest request, Root root, string name)
        {
            hub.Reply = reply;
            var error = await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(request, root.Store), name);
            Check.True(!error.Message.Contains(request.Token), $"{name}: token xabarda yo'q");
            Check.True(!File.Exists(Path.Combine(root.Companion, "device.json")) && !File.Exists(Path.Combine(root.Helper, "helper.key")), $"{name}: hech narsa yozilmaydi");
            return error;
        }

        using var root = new Root();
        var before = hub.Claims.Count;
        // 401: imzosiz so'rov qayta yuborilmaydi (aks holda token cheklovi va audit ikki marta uriladi).
        var rejected = await Fails(_ => Envelope(401, "unauthenticated"), hub.Request(Nse), root, "rad etilgan token");
        Check.True(rejected.ExitCode == 4 && hub.Claims.Count == before + 1, "rad etilgan token: 4, claim bir marta");
        var taken = await Fails(_ => Envelope(409, "conflict", "already_enrolled"), hub.Request(Nse), root, "already_enrolled");
        Check.True(taken.ExitCode == 4 && taken.Message.Contains("409 conflict already_enrolled"), "409 sababi xabarda");
        var limit = await Fails(_ => Envelope(409, "conflict", "token_device_limit"), hub.Request(Nse), root, "token_device_limit");
        Check.True(limit.ExitCode == 4 && limit.Message.Contains("token_device_limit"), "token_device_limit: 4");
        var busy = await Fails(_ => Envelope(429, "rate_limited"), hub.Request(Nse), root, "429");
        Check.True(busy.ExitCode == 3 && busy.Message.Contains("busy"), "429: 3, hub band");
        Check.Eq((await Fails(_ => Envelope(500, "internal"), hub.Request(Nse), root, "500")).ExitCode, 3, "500: 3");
        Check.Eq((await Fails(_ => TestReply.Json(201, "{}"), hub.Request(Nse), root, "bo'sh javob")).ExitCode, 3, "yaroqsiz javob: 3");

        var sent = hub.Server.Requests.Count;
        var tls = await Fails(null, hub.Request(Nse) with { CaPem = TestCa.Create("other").Pem }, root, "begona CA");
        Check.True(tls.ExitCode == 3 && tls.Message.Contains("certificate"), "noto'g'ri CA: 3");
        Check.Eq((await Fails(null, hub.Request(Nse) with { CaPem = null }, root, "CA'siz")).ExitCode, 3, "CA'siz (tizim ildizlari): 3");
        Check.Eq((await Fails(null, hub.Request(Nse) with { CaPem = "junk" }, root, "yaroqsiz PEM")).ExitCode, 2, "yaroqsiz CA matni: 2");
        foreach (var origin in new[] { "http://localhost:1", hub.Origin + "/", "https://user@localhost:1", "hub.school.lan" })
            Check.Eq((await Fails(null, hub.Request(Nse) with { Hub = origin }, root, $"origin {origin}")).ExitCode, 2, $"oddiy https origin emas: {origin}");
        foreach (var token in new[] { "a b", "nse_é", new string('a', 513) })
            Check.Eq((await Fails(null, hub.Request(token), root, "token shakli")).ExitCode, 2, "token faqat ko'rinadigan ASCII, 512 gacha");
        // Katalogga yozib bo'lmasa claim'dan oldin to'xtaydi: token sarflanmaydi.
        root.Deny = _ => new UnauthorizedAccessException("rad");
        var denied = await Fails(null, hub.Request(Nse), root, "yozib bo'lmaydigan katalog");
        Check.True(denied.ExitCode == 2 && denied.Message.Contains("administrator") && hub.Server.Requests.Count == sent, "2, hubga so'rov ketmaydi");
        // Ota katalog tekshirilmaguncha (protect rad etsa) hech narsa o'chirilmaydi: u begona daraxt bo'lishi mumkin.
        var planted = Path.Combine(root.Companion + ".new", "planted");
        Directory.CreateDirectory(root.Companion + ".new");
        File.WriteAllText(planted, "x");
        await Fails(null, hub.Request(Nse), root, "ishonchsiz ota katalog");
        Check.True(File.Exists(planted), "himoyadan oldin staging o'chirilmaydi");
        // Windows ACL xatosi (`DataDir`) Win32Exception bo'ladi.
        root.Deny = _ => new System.ComponentModel.Win32Exception(5);
        Check.Eq((await Fails(null, hub.Request(Nse), root, "Win32 ACL xatosi")).ExitCode, 2, "Win32Exception ham 2");
    }

    private static async Task Rerun()
    {
        await using var hub = new Hub();
        using var root = new Root();
        await Enrollment.EnrollAsync(hub.Request(Nse), root.Store);
        var before = File.ReadAllText(Path.Combine(root.Companion, "device.json"));
        var first = hub.Device;
        var again = await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(hub.Request(Nse), root.Store), "qayta enroll --force'siz");
        Check.True(again.ExitCode == 4 && hub.Claims.Count == 1 && File.ReadAllText(Path.Combine(root.Companion, "device.json")) == before,
            "allaqachon ro'yxatdan o'tgan: 4, hubga borilmaydi, fayllar o'zgarmaydi");

        // --force rad etilsa eski ro'yxatdan o'tish butun qoladi.
        hub.Reply = _ => Envelope(409, "conflict", "already_enrolled");
        await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(hub.Request(Nse, force: true), root.Store), "--force rad etildi");
        Check.Eq(root.Store.Load()!.DeviceId, first, "rad etilgan --force eski profilni buzmaydi");
        hub.Reply = null;
        hub.Device = Guid.NewGuid();
        await Enrollment.EnrollAsync(hub.Request(Nse, force: true), root.Store);
        Check.True(root.Store.Load()!.DeviceId == hub.Device && hub.Device != first, "--force yangi qurilma yozadi");
        Check.Eq(Directory.GetDirectories(root.Dir).Length, 2, "--force'dan keyin .old qolmaydi");

        // Yarmida uzilgan: oldingi urinishning staging qoldig'i preflight'ni to'smaydi va qayta ishlashga xalaqit bermaydi.
        using var half = new Root();
        Directory.CreateDirectory(half.Companion + ".new");
        File.WriteAllText(Path.Combine(half.Companion + ".new", "device.key"), "yarim");
        Directory.CreateDirectory(Path.Combine(half.Helper, "helper.key"));
        var broken = await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(hub.Request(Nse), half.Store), "claim'dan keyin yozib bo'lmadi");
        Check.True(broken.ExitCode == 3 && broken.Message.Contains("retire"), "qurilmani panelda chiqarish kerakligi aytiladi (3)");
        Check.Eq(CompanionProfile.Inspect(half.Companion).State, ProfileState.Clean, "yarim holat preflight'da toza");
        Directory.Delete(Path.Combine(half.Helper, "helper.key"));
        await Enrollment.EnrollAsync(hub.Request(Nse), half.Store);
        Check.Eq(CompanionProfile.Inspect(half.Companion).State, ProfileState.Installed, "qayta urinish o'tadi");

        // Profil fayllari o'rtasida uzilsa ham (`device.key` yozildi, `device.json` yozilmadi) `companion` paydo bo'lmaydi.
        using var torn = new Root();
        torn.After = path =>
        {
            if (path.EndsWith(".new", StringComparison.Ordinal)) Directory.CreateDirectory(Path.Combine(path, "device.json"));
        };
        await Check.ThrowsAsync<EnrollException>(() => Enrollment.EnrollAsync(hub.Request(Nse), torn.Store), "profil yozuvi o'rtasida uzildi");
        Check.True(!Directory.Exists(torn.Companion) && CompanionProfile.Inspect(torn.Companion).State == ProfileState.Clean, "yarim profil yo'q");
        torn.After = null;
        await Enrollment.EnrollAsync(hub.Request(Nse), torn.Store);
        Check.Eq(CompanionProfile.Inspect(torn.Companion).State, ProfileState.Installed, "uzilgan staging keyingi urinishga xalaqit bermaydi");

        // ConfigureHelper (Go `set-hub`): profildan qayta yozadi; helper.key yo'q bo'lsa xato.
        File.Delete(Path.Combine(half.Helper, "device.json"));
        File.Delete(Path.Combine(half.Helper, "hub-ca.pem"));
        half.Store.ConfigureHelper();
        Check.True(File.ReadAllText(Path.Combine(half.Helper, "device.json")).Contains(hub.Device.ToString()) && File.Exists(Path.Combine(half.Helper, "hub-ca.pem")),
            "helper sozlamalari qayta yoziladi");
        File.Delete(Path.Combine(half.Helper, "helper.key"));
        Check.Throws<InvalidOperationException>(half.Store.ConfigureHelper, "helper.key yo'q: xato");
    }

    private static async Task Cli()
    {
        await using var hub = new Hub();
        using var root = new Root();
        var caFile = Path.Combine(root.Dir, "..", Path.GetFileName(root.Dir) + ".pem");
        // UTF-8 BOM (Windows muharrirlari) olib tashlanadi.
        File.WriteAllText(caFile, hub.Ca.Pem, new UTF8Encoding(true));
        async Task<(int Code, string Text)> Run(string[] args, string? env, string? stdin = null, string? machine = Guid1)
        {
            var lines = new List<string>();
            var code = await EnrollCli.RunAsync(args, env, () => stdin, () => machine, root.Store, lines.Add, lines.Add);
            return (code, string.Join('\n', lines));
        }
        foreach (var args in new string[][] { [], ["--hub", hub.Origin], ["--hub", "http://hub"], ["--bogus"], ["--hub"] })
            Check.Eq((await Run(args, null)).Code, 2, $"usage: {string.Join(' ', args)}");
        var (code, text) = await Run(["--hub", hub.Origin, $"--token={Nse}"], null);
        Check.True(code == 2 && !text.Contains(Nse), "--token=... qabul qilinmaydi va chiqarilmaydi");
        (code, text) = await Run(["--hub", hub.Origin, "--token", Nse], null);
        Check.True(code == 2 && !text.Contains(Nse), "xizmat CLI'da --token yo'q (argv'da token bo'lmaydi)");
        (code, text) = await Run(["--hub", hub.Origin, Nse], null);
        Check.True(code == 2 && !text.Contains(Nse), "pozitsion token chiqarilmaydi");
        Check.Eq((await Run(["--hub", hub.Origin, "--ca", "/no/such.pem"], Nse)).Code, 2, "CA fayli yo'q: 2");
        Check.Eq((await Run(["--hub", hub.Origin, "--ca", caFile], Nsk, machine: null)).Code, 2, "nsk_ MachineGuid o'qilmadi: 2");
        Check.Eq(hub.Claims.Count, 0, "usage xatolarida hubga so'rov yo'q");

        // cmd.exe `set X=nse_... &&` oxiriga bo'sh joy qo'shadi.
        (code, text) = await Run(["--hub", hub.Origin, "--ca", caFile], $" {Nse} ");
        Check.True(code == 0 && text.Contains(hub.Device.ToString()) && !text.Contains(Nse), "muhitdagi token: 0, faqat deviceId chiqadi");
        Check.Eq(hub.Claims.Single()["token"]!.GetValue<string>(), Nse, "token bo'sh joylarsiz");
        (code, text) = await Run(["--hub", hub.Origin, "--ca", caFile], Nse);
        Check.True(code == 4 && !text.Contains(Nse), "allaqachon ro'yxatdan o'tgan: 4");
        (code, _) = await Run(["--hub", hub.Origin, "--ca", caFile, "--force", "--token-stdin"], "nse_env_ignored", $"{Nsk}\r");
        Check.True(code == 0 && hub.Claims[^1]["token"]!.GetValue<string>() == Nsk, "--token-stdin muhitdan ustun");
        File.Delete(caFile);
    }
}
