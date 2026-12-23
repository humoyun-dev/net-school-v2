using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

// Task 18 (D08): `.nsu` tekshiruvi (`update-bundle.test.ts`, Go `update_test.go` vektorlari), yangilanish holati, drayver
// (pwsh + soxta msiexec), dastur agenti bilan ulanishi va Electron siyosati qoldig'i. Imzo kaliti har ishga tushishda yangi.
internal static class UpdateChecks
{
    private const string Id = "0b6c1f3e-5a2d-4c8b-9e1f-2a3b4c5d6e7f";
    private const long Own = 1000, Next = 2000;
    private static readonly byte[] Seed = RandomNumberGenerator.GetBytes(32);
    private static byte[] PublicKey => new Ed25519PrivateKeyParameters(Seed, 0).GeneratePublicKey().GetEncoded();

    public static async Task RunAsync()
    {
        ReleaseScriptVector();
        Verify();
        Extract();
        await Apply();
        Lifecycle();
        await Agent();
        await Driver();
        LockPolicy();
        await Reachable();
    }

    private static string Temp() => Directory.CreateTempSubdirectory("ns-update-").FullName;

    private static byte[] Zip(params (string Name, string Body)[] entries)
    {
        var buffer = new MemoryStream();
        using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, true))
            foreach (var (name, body) in entries)
                using (var stream = zip.CreateEntry(name).Open())
                    stream.Write(Encoding.UTF8.GetBytes(body));
        return buffer.ToArray();
    }

    private static byte[] Good() => Zip((UpdateBundle.PackageName, "yangi msi"));

    // bundle.mjs formati; `manifest` imzolashdan oldin o'zgartiriladi.
    private static byte[] Bundle(byte[] zip, long sequence = Next, string arch = "amd64", string os = "windows", string purpose = "netschool-companion-update",
        string? sha = null, long? size = null, byte[]? seed = null)
    {
        var manifest = JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["purpose"] = purpose, ["version"] = "v2", ["sequence"] = sequence, ["arch"] = arch, ["os"] = os,
            ["size"] = size ?? zip.Length, ["sha256"] = sha ?? Convert.ToHexStringLower(SHA256.HashData(zip)),
        });
        var signer = new Ed25519Signer();
        signer.Init(true, new Ed25519PrivateKeyParameters(seed ?? Seed, 0));
        signer.BlockUpdate(manifest, 0, manifest.Length);
        return [.. "NSUPDATE1\n"u8, .. manifest, (byte)'\n', .. Encoding.ASCII.GetBytes(Convert.ToBase64String(signer.GenerateSignature())), (byte)'\n', .. zip];
    }

    private static string Code(byte[] bundle, long own = Own, string arch = "amd64", byte[]? key = null)
    {
        try
        {
            UpdateBundle.Verify(new MemoryStream(bundle), key ?? PublicKey, own, arch);
            return "ok";
        }
        catch (UpdateRefusedException e) { return e.Code; }
    }

    // Reliz skripti (JS) yasagan paket: ikki tomon formati mos. Ichida Go helper bor, ya'ni .NET uni o'rnatmaydi.
    private static void ReleaseScriptVector()
    {
        var testdata = "native/helper/internal/update/testdata/";
        var key = Convert.FromBase64String(File.ReadAllText(Check.RepoFile(testdata + "js.pub")).Trim());
        using var file = File.OpenRead(Check.RepoFile(testdata + "js.nsu"));
        var (manifest, offset) = UpdateBundle.Verify(file, key, 1, "amd64");
        Check.True(manifest is { Version: "fixture", Sequence: 1_800_000_000 } && offset > 0, "reliz skripti paketi tekshiruvdan o'tadi");
        var dir = Temp();
        Check.Eq(Check.Throws<UpdateRefusedException>(() => UpdateBundle.ExtractPackage(file, offset, Path.Combine(dir, "1.msi")), "Go helper paketi ochilmaydi").Code,
            "bad_package", "Go helper paketi: bad_package");
        Check.True(Directory.GetFiles(dir).Length == 0, "rad etilgan paketdan fayl qolmaydi");
    }

    private static void Verify()
    {
        Check.Eq(Code(Bundle(Good())), "ok", "to'g'ri paket");
        Check.Eq(Code(Bundle(Good(), os: "")), "ok", "os bo'sh: eski paket, Windows");
        Check.Eq(Code(Bundle(Good(), seed: RandomNumberGenerator.GetBytes(32))), "bad_signature", "boshqa kalit");
        Check.Eq(Code(Bundle(Good(), purpose: "x")), "bad_signature", "boshqa maqsad");
        var tampered = Bundle(Good());
        tampered[Array.IndexOf(tampered, (byte)'2')]++;
        Check.Eq(Code(tampered), "bad_signature", "o'zgartirilgan manifest");
        Check.Eq(Code("NSUPDATE1\nqisqa"u8.ToArray()), "bad_signature", "uzilgan sarlavha");
        Check.Eq(Code([.. "NSUPDATE1\n"u8, .. new byte[9000]]), "bad_signature", "cheksiz qator");
        Check.Eq(Code(Bundle(Good()), own: Next), "not_newer", "teng tartib raqami");
        Check.Eq(Code(Bundle(Good()), own: Next + 1), "not_newer", "eski tartib raqami");
        Check.Eq(Code(Bundle(Good(), arch: "arm64")), "wrong_arch", "boshqa arxitektura");
        Check.Eq(Code(Bundle(Good(), os: "linux")), "wrong_os", "boshqa OS");
        Check.Eq(Code(Bundle(Good(), sha: new string('0', 64))), "checksum_mismatch", "buzilgan zip");
        Check.Eq(Code(Bundle(Good(), size: Good().Length + 1)), "checksum_mismatch", "o'lcham mos emas");
        Check.Eq(Code([.. Bundle(Good()), 0]), "checksum_mismatch", "oxiriga qo'shilgan bayt");
    }

    private static void Extract()
    {
        var dir = Temp();
        var target = Path.Combine(dir, "2000.msi");
        string Result(byte[] zip)
        {
            try
            {
                UpdateBundle.ExtractPackage(new MemoryStream(zip), 0, target);
                return "ok";
            }
            catch (UpdateRefusedException e) { return e.Code; }
        }
        Check.Eq(Result(Good()), "ok", "talaba MSI chiqariladi");
        Check.Eq(File.ReadAllText(target), "yangi msi", "MSI baytlari");
        Check.Eq(Directory.GetFiles(dir).Length, 1, "vaqtinchalik fayl qolmaydi");
        File.Delete(target);
        foreach (var (name, zip) in new[]
        {
            ("ikkinchi yozuv", Zip((UpdateBundle.PackageName, "a"), ("extra.exe", "b"))), ("yo'l bilan", Zip(("../" + UpdateBundle.PackageName, "a"))),
            ("ichki katalog", Zip(("x/" + UpdateBundle.PackageName, "a"))), ("boshqa nom", Zip(("netschool-helper.exe", "MZ"))),
            ("bo'sh zip", Zip()), ("zip emas", "zip emas"u8.ToArray()),
        })
            Check.Eq(Result(zip), "bad_package", $"rad etiladi: {name}");
        Check.Eq(Directory.GetFiles(dir).Length, 0, "rad etilgandan fayl qolmaydi");
    }

    private sealed class Host : IUpdateHost
    {
        public PackageFacts Facts = new(SelfUpdate.Family, true, Next);
        public Exception? ProbeError, LaunchError;
        public int Launches;

        public PackageFacts Probe(string msi) => ProbeError is { } e ? throw e : Facts;

        public Task LaunchAsync()
        {
            Launches++;
            return LaunchError is { } e ? Task.FromException(e) : Task.CompletedTask;
        }
    }

    private sealed class Rig
    {
        public readonly string Dir = Temp();
        public readonly Host Host = new();
        public readonly FakeClock Clock = new();
        public int Prepared;
        // Ishonchsiz (o'quvchi oldindan yaratgan) katalog: `prepare` uni ichidagilar bilan chetga oladi.
        public bool Planted;
        public SelfUpdate Update(long own = Own, byte[]? key = null, Func<bool>? deviceOnline = null) =>
            new(Dir, key ?? PublicKey, own, "amd64", Host, Clock, () =>
            {
                // Xizmatdagi kabi: himoyalangan kataloglar (`msi` bilan) yozishdan oldin yaratiladi.
                Prepared++;
                if (Planted) Directory.Delete(Path.Combine(Dir, "msi"), true);
                Planted = false;
                Directory.CreateDirectory(Path.Combine(Dir, "msi"));
            }, deviceOnline: deviceOnline);
        public string BundleFile(byte[]? bytes = null)
        {
            var path = Path.Combine(Dir, "in.nsu");
            File.WriteAllBytes(path, bytes ?? Bundle(Good()));
            return path;
        }
        // Ishlayotgan versiyaning saqlangan paketi: qaytish nuqtasi.
        public void SaveCurrent(long own = Own)
        {
            Directory.CreateDirectory(Path.Combine(Dir, "msi"));
            File.WriteAllText(Path.Combine(Dir, "msi", $"{own}.msi"), "eski msi");
        }
        public void Phase(string phase) => File.WriteAllText(Path.Combine(Dir, "plan.json"),
            $$"""{"id":"{{Id}}","sequence":{{Next}},"previous":{{Own}},"phase":"{{phase}}"}""");
    }

    private static Task<bool> Yes() => Task.FromResult(true);

    private static async Task Apply()
    {
        var rig = new Rig();
        Check.True(!new SelfUpdate(rig.Dir, null, Own, "amd64", rig.Host, rig.Clock).Supported &&
                   !rig.Update(own: 0).Supported && !rig.Update(key: new byte[31]).Supported && rig.Update().Supported,
            "kalit va raqamsiz yig'ilgan xizmat o'zini yangilamaydi");
        Check.Eq((await rig.Update(own: 0).ApplyAsync(Id, rig.BundleFile(), Yes))!.Code, "not_supported", "dev build: not_supported");
        Check.Eq((await rig.Update().ApplyAsync(Id, rig.BundleFile(), Yes))!.Code, "no_rollback_package", "N−1 paketi yo'q: yangilanmaydi");
        Check.True(rig.Host.Launches == 0 && (!Directory.Exists(Path.Combine(rig.Dir, "msi")) || Directory.GetFiles(Path.Combine(rig.Dir, "msi")).Length == 0), "rad etilganda drayver ham, paket ham yo'q");
        var planted = new Rig { Planted = true };
        planted.SaveCurrent();
        Check.Eq((await planted.Update().ApplyAsync(Id, planted.BundleFile(), Yes))?.Code, "no_rollback_package",
            "ishonchsiz katalogdagi \"N−1\" qaytish nuqtasi deb olinmaydi (avval himoya, keyin tekshiruv)");

        rig.SaveCurrent();
        Check.Eq((await rig.Update().ApplyAsync(Id, rig.BundleFile(Bundle(Good(), sequence: Own)), Yes))!.Code, "not_newer", "eski paket rad etiladi");
        foreach (var (name, facts) in new[]
        {
            ("boshqa oila", rig.Host.Facts with { UpgradeCode = "{11111111-1111-1111-1111-111111111111}" }),
            ("foydalanuvchi doirasi", rig.Host.Facts with { PerMachine = false }),
            ("ichki raqam manifestdan boshqa", rig.Host.Facts with { Sequence = Next - 1 }),
        })
        {
            var bad = new Rig { Host = { Facts = facts } };
            bad.SaveCurrent();
            Check.Eq((await bad.Update().ApplyAsync(Id, bad.BundleFile(), Yes))!.Code, "bad_package", $"MSI rad etiladi: {name}");
            Check.True(bad.Host.Launches == 0 && !File.Exists(bad.Update().Package(Next)) && bad.Update().Plan() == null, $"o'rnatilmaydi: {name}");
        }
        rig.Host.ProbeError = new IOException("msi ochilmadi");
        Check.Eq((await rig.Update().ApplyAsync(Id, rig.BundleFile(), Yes))!.Code, "bad_package", "o'qilmagan MSI");
        rig.Host.ProbeError = null;

        await Check.ThrowsAsync<UpdateDeferredException>(() => rig.Update().ApplyAsync(Id, rig.BundleFile(), () => Task.FromResult(false)),
            "dars boshlangan yoki amal bekor: keyinga");
        Check.True(rig.Host.Launches == 0 && rig.Update().Plan() == null && !File.Exists(rig.Update().Package(Next)), "keyinga qoldirilganda iz qolmaydi");

        rig.Host.LaunchError = new IOException("Task Scheduler");
        Check.Eq((await rig.Update().ApplyAsync(Id, rig.BundleFile(), Yes))!.Code, "install_failed", "drayver ishga tushmadi");
        Check.True(rig.Update().Plan() == null && File.Exists(rig.Update().Package(Own)), "reja o'chadi, N−1 qoladi");

        rig.Host.LaunchError = null;
        var update = rig.Update();
        Check.True(await update.ApplyAsync(Id, rig.BundleFile(), Yes) == null, "drayverga topshirildi: natija hali yo'q");
        Check.Eq(update.Plan(), new UpdatePlan(Id, Next, Own, "install"), "plan.json");
        Check.Eq(File.ReadAllText(update.Package(Next)), "yangi msi", "yangi MSI saqlandi");
        Check.True(rig.Prepared > 0, "katalog himoyasi yozishdan oldin tayyorlanadi");
        await Check.ThrowsAsync<UpdateDeferredException>(() => update.ApplyAsync(Id, rig.BundleFile(), Yes), "bitta vaqtda bitta yangilanish");
    }

    private static void Lifecycle()
    {
        var rig = new Rig();
        rig.SaveCurrent();
        rig.SaveCurrent(Next);
        rig.SaveCurrent(5);
        var newer = rig.Update(own: Next);
        var older = rig.Update();
        Check.True(older.Finished() == null, "reja yo'q: natija yo'q");

        var alive = Path.Combine(rig.Dir, "alive");
        rig.Phase("confirm");
        older.Alive();
        Check.True(!File.Exists(alive), "eski xizmat tasdiq yozmaydi");
        newer.Alive();
        newer.Alive();
        Check.Eq(File.ReadAllText(alive), "2000", "yangi xizmat hubga yetganini bildiradi");
        File.Delete(alive);
        rig.Phase("rollback");
        newer.Alive();
        Check.True(!File.Exists(alive), "qaytish boshlangach tasdiq yozilmaydi");

        foreach (var (phase, outcome, code) in new[] { ("done", "done", (string?)null), ("rolled_back", "failed", "rolled_back") })
        {
            rig.Phase(phase);
            Check.Eq(older.Finished(), (Id, new SoftwareResult(outcome, code)), $"{phase} natijasi");
        }
        foreach (var phase in new[] { "install", "reboot", "confirm", "rollback" })
        {
            rig.Phase(phase);
            Check.True(older.Finished() == null, $"{phase}: kutiladi");
        }
        // Qaytish bajarilmaguncha natija yo'q va paketlar o'chmaydi: aks holda buzilgan reliz qolib, N−1 yo'qolardi.
        foreach (var phase in new[] { "rollback", "reboot" })
        {
            rig.Phase(phase);
            foreach (var version in new[] { older, newer })
            {
                version.Finished();
                rig.Clock.Advance(48 * 60 * 60_000);
                Check.True(version.Finished() == null, $"{phase} bosqichi hech qachon yakunlangan deb olinmaydi");
            }
        }
        newer.Alive();
        Check.True(!File.Exists(alive), "qayta yuklash kutilayotganda tasdiq yozilmaydi");
        foreach (var boot in new[] { "5000", "null" })
        {
            File.WriteAllText(Path.Combine(rig.Dir, "plan.json"), $$"""{"id":"{{Id}}","sequence":{{Next}},"previous":{{Own}},"phase":"reboot","boot":{{boot}}}""");
            Check.Eq(older.Plan(), new UpdatePlan(Id, Next, Own, "reboot"), $"drayver qo'shgan boot={boot} rejani buzmaydi");
        }
        rig.Phase("confirm");
        older.Finished();
        rig.Clock.Advance(2 * 60 * 60_000);
        Check.Eq(older.Finished(), (Id, new SoftwareResult("failed", "rolled_back")), "drayver yo'qolgan, eski versiya: rolled_back");
        Check.Eq(newer.Finished(), null, "muddat har jarayonda alohida");
        rig.Clock.Advance(2 * 60 * 60_000);
        Check.Eq(newer.Finished(), (Id, new SoftwareResult("done")), "drayver yo'qolgan, yangi versiya: done");

        newer.Clear();
        Check.True(newer.Plan() == null && !File.Exists(older.Package(Own)) && !File.Exists(older.Package(5)) && File.Exists(older.Package(Next)),
            "tozalashda faqat ishlayotgan versiya paketi qoladi");

        // O'rnatish manbasidan N−1 nusxasi.
        var keep = new Rig();
        keep.Host.Facts = keep.Host.Facts with { Sequence = Own };
        var target = keep.Update().Package(Own);
        static MemoryStream Source(string text) => new(Encoding.UTF8.GetBytes(text));
        keep.Update(own: Next).Keep(Source("boshqa raqam"));
        Check.True(Directory.GetFiles(Path.Combine(keep.Dir, "msi")).Length == 0, "boshqa raqamli manba saqlanmaydi");
        keep.Update(own: 0).Keep(Source("dev"));
        Check.True(!File.Exists(target), "dev build hech narsa saqlamaydi");
        keep.Update().Keep(Source("o'rnatilgan msi"));
        Check.Eq(File.ReadAllText(target), "o'rnatilgan msi", "o'rnatilgan paket saqlandi");
        keep.Update().Keep(Source("boshqa"));
        Check.Eq(File.ReadAllText(target), "o'rnatilgan msi", "bir marta: ustiga yozilmaydi");
        keep.Planted = true;
        keep.Update().Keep(Source("haqiqiy msi"));
        Check.Eq(File.ReadAllText(target), "haqiqiy msi", "ishonchsiz katalogdagi fayl saqlangan paket deb olinmaydi");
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

    private static async Task Agent()
    {
        var rig = new Rig();
        rig.SaveCurrent();
        var bundle = Bundle(Good());
        var hub = new FakeSoftwareHub
        {
            Package = bundle,
            Action = Encoding.UTF8.GetBytes($$$"""{"action":{"id":"{{{Id}}}","type":"update","format":"nsu","sha256":"{{{Convert.ToHexStringLower(SHA256.HashData(bundle))}}}","size":{{{bundle.Length}}},"publishers":[]}}"""),
        };
        var installer = new FakeInstaller();
        var dir = Temp();
        var journal = Path.Combine(dir, "software-journal.json");
        SoftwareAgent New(SelfUpdate? update) => new(hub, installer, () => dir, journal, null, update);

        Check.True(New(null).Features.SequenceEqual(["software"]) && New(rig.Update(own: 0)).Features.SequenceEqual(["software"]) &&
                   New(rig.Update()).Features.SequenceEqual(["software", "update"]), "`update` faqat kalitli build'da e'lon qilinadi");

        var agent = New(rig.Update());
        agent.Hint(Id, lesson: true);
        for (var i = 0; i < 8; i++) await Settle(agent, i * 40_000);
        Check.True(rig.Host.Launches == 0 && hub.Reports.Count == 0 && hub.Downloads >= 6, "dars paytida o'rnatilmaydi va urinish sanalmaydi");
        agent.Hint(Id, lesson: false);
        await Settle(agent, 1_000_000);
        Check.True(rig.Host.Launches == 1 && hub.Reports.Count == 0 && !File.Exists(journal), "drayverga topshirildi, natija hali yo'q");
        var downloads = hub.Downloads;
        agent = New(rig.Update());
        agent.Hint(Id);
        await Settle(agent, 2_000_000);
        Check.True(hub.Downloads == downloads && rig.Host.Launches == 1, "drayver ishlayotganda qayta yuklanmaydi (xizmat qayta ishga tushsa ham)");
        Check.True(Directory.GetFiles(dir, "*.nsu").Length == 0, "yuklangan paket o'chirildi");

        // Qurilma heartbeat'i sharti yangilanishdan OLDINGI holatdan (eski xizmat rejaga yozadi). O'tayotgan bo'lsa yangi xizmatda ham
        // shart; profili buzilgan yoki hub rad etgan kompyuter avvalgidek faqat helper bilan tasdiqlaydi, aks holda har reliz qaytardi.
        foreach (var before in new[] { true, false })
        {
            var pc = new Rig();
            pc.SaveCurrent();
            var online = before;
            Check.True(await pc.Update(deviceOnline: () => online).ApplyAsync(Id, pc.BundleFile(), Yes) == null, "drayverga topshirildi");
            // Drayver bosqichni almashtiradi, qolgan maydonlarni saqlaydi.
            var plan = Path.Combine(pc.Dir, "plan.json");
            File.WriteAllText(plan, File.ReadAllText(plan).Replace("\"install\"", "\"confirm\""));
            online = false;
            var next = pc.Update(own: Next, deviceOnline: () => online);
            var alive = Path.Combine(pc.Dir, "alive");
            var name = before ? "oldin heartbeat o'tayotgan" : "oldin ham heartbeat o'tmagan (buzilgan profil, rad etilgan)";
            next.Alive();
            Check.Eq(File.Exists(alive), !before, $"{name}: yangi xizmatda heartbeat'siz tasdiq");
            next.Finished();
            pc.Clock.Advance(48 * 60 * 60_000);
            Check.Eq(next.Finished()?.Result.Outcome, before ? null : "done", $"{name}: drayver yo'qolsa heartbeat'siz natija");
            online = true;
            next.Alive();
            Check.Eq(File.ReadAllText(alive), "2000", $"{name}: heartbeat o'tgach tasdiq bor");
            Check.Eq(next.Finished()?.Result.Outcome, "done", $"{name}: heartbeat o'tgach done");
        }

        var waiting = new Rig();
        waiting.Phase("rollback");
        var said = new List<string>();
        var blocked = new SoftwareAgent(hub, installer, () => dir, Path.Combine(Temp(), "software-journal.json"), said.Add, waiting.Update());
        var fetches = hub.Fetches;
        blocked.Hint(Id);
        for (var i = 0; i < 3; i++) await Settle(blocked, i);
        Check.True(hub.Fetches == fetches && said.Count(l => l.Contains("qaytish")) == 1, "qaytish kutilmoqda: amal olinmaydi, sabab bir marta yoziladi");
        waiting.Phase("reboot");
        said.Clear();
        blocked = new SoftwareAgent(hub, installer, () => dir, Path.Combine(Temp(), "software-journal.json"), said.Add, waiting.Update());
        blocked.Hint(Id);
        for (var i = 0; i < 3; i++) await Settle(blocked, i);
        Check.True(hub.Fetches == fetches && said.Count(l => l.Contains("qayta yuklash")) == 1, "qayta yuklash kutilmoqda: sabab bir marta yoziladi");

        // Yangi xizmat: hubga yetdi, drayver "done" yozdi.
        agent = New(rig.Update(own: Next));
        await Settle(agent, 0);
        agent.Online();
        Check.True(File.Exists(Path.Combine(rig.Dir, "alive")), "Online tasdiq yozadi");
        rig.Phase("done");
        await Settle(agent, 1);
        await Settle(agent, 2);
        Check.True(hub.Reports.SequenceEqual([$$"""{{Id}} {"outcome":"done"}"""]) && rig.Update().Plan() == null, "natija bir marta yuboriladi, reja o'chadi");

        // Buzilgan reliz: drayver qaytardi, eski xizmat xabar beradi.
        var back = new Rig();
        hub.Reports.Clear();
        back.Phase("rolled_back");
        var other = Path.Combine(Temp(), "software-journal.json");
        agent = new SoftwareAgent(hub, installer, () => dir, other, null, back.Update());
        agent.Hint(Id);
        await Settle(agent, 0);
        Check.True(hub.Reports.SequenceEqual([$$"""{{Id}} {"outcome":"failed","code":"rolled_back"}"""]) && back.Host.Launches == 0,
            "rolled_back yuboriladi va shu amal qayta bajarilmaydi");
        Check.True(installer.Runs.Count == 0, "yangilanish msiexec'ni xizmatdan ishga tushirmaydi");
    }

    // Drayver matni haqiqiy PowerShell'da (SDK konteyneridagi pwsh), msiexec o'rnida shell skript. Windows PowerShell 5.1,
    // Task Scheduler va haqiqiy msiexec fizik Windows'da.
    private static async Task Driver()
    {
        if (OperatingSystem.IsWindows() || !File.Exists("/usr/bin/pwsh"))
        {
            Console.WriteLine("SKIP drayver: /usr/bin/pwsh yo'q");
            return;
        }
        // Linux chiqish kodi 8 bit: 3010 va 1618 sinov nusxasida 194 va 82 bilan almashtiriladi (mantiq o'sha).
        var script = Path.Combine(Temp(), "driver.ps1");
        // Standart o'quvchi ham ishlasin: WMI o'rnida qat'iy vaqtli obyekt (`current: "wmi"` da `-BootFile` berilmaydi).
        File.WriteAllText(script, SelfUpdate.DriverScript().Replace("3010", "194").Replace("1618", "82")
            .Replace("Get-CimInstance Win32_OperatingSystem", "[pscustomobject]@{ LastBootUpTime = [datetime]::SpecifyKind('2026-01-01T08:00:00', 'Utc') }"));
        // Windows'da xizmat o'qiyotgan `plan.json` almashtirilmaydi (ulashish to'qnashuvi); Linux'da buni soxta `Move-Item` beradi.
        string Colliding(int times)
        {
            var copy = Path.Combine(Temp(), "driver.ps1");
            File.WriteAllText(copy, File.ReadAllText(script).Replace("$ErrorActionPreference = 'Stop'", "$ErrorActionPreference = 'Stop'\n$script:collisions = " + times +
                "\nfunction Move-Item { param([switch]$Force, $LiteralPath, $Destination)\n" +
                "    if ($script:collisions -gt 0) { $script:collisions--; throw [IO.IOException]::new('sharing violation') }\n" +
                "    Microsoft.PowerShell.Management\\Move-Item -Force:$Force -LiteralPath $LiteralPath -Destination $Destination }"));
            return copy;
        }

        // `codes`: ketma-ket chaqiruvlarning chiqish kodlari; `alive`: N o'rnatilgach yangi xizmat yozadigan matn.
        // `during`: msiexec chaqirilganda bajariladigan qo'shimcha shell satri (`$DIR` — drayver katalogi).
        async Task<(int Exit, string Phase, string[] Calls)> Run(string phase, int[] codes, string? alive = null, string plan = "", string during = "", bool confirms = false,
            string? current = "5000", string? recorded = null, int collisions = 0)
        {
            var dir = Temp();
            var rig = new Rig();
            var boot = Path.Combine(dir, "boot");
            if (current != null) File.WriteAllText(boot, current);
            var waits = recorded == null ? "" : $",\"boot\":{recorded}";
            if (plan.Length == 0) plan = $$"""{"id":"{{Id}}","sequence":{{Next}},"previous":{{Own}},"phase":"{{phase}}"{{waits}}}""";
            if (phase.Length != 0) File.WriteAllText(Path.Combine(dir, "plan.json"), plan);
            File.WriteAllText(Path.Combine(dir, "alive"), "2000");
            if (phase == "install") File.WriteAllText(Path.Combine(dir, "alive"), "eski urinish");
            var msiexec = Path.Combine(dir, "msiexec.sh");
            File.WriteAllText(msiexec, "#!/bin/sh\necho \"$@\" >> " + dir + "/calls\nn=$(wc -l < " + dir + "/calls)\n" + during.Replace("$DIR", dir) + "\n" +
                (alive == null ? "" : $"printf '%s' '{alive}' > {dir}/alive\n") + $"set -- {string.Join(' ', codes)}\neval \"exit \\${{$n:-0}}\"\n");
            File.SetUnixFileMode(msiexec, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var start = new ProcessStartInfo("/usr/bin/pwsh") { RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var argument in new[] { "-NoProfile", "-NonInteractive", "-File", collisions == 0 ? script : Colliding(collisions), "-Dir", dir, "-Msiexec", msiexec, "-ConfirmSeconds", "2", "-BusySeconds", "0" })
                start.ArgumentList.Add(argument);
            if (current != "wmi")
            {
                start.ArgumentList.Add("-BootFile");
                start.ArgumentList.Add(boot);
            }
            using var process = Process.Start(start)!;
            var error = process.StandardError.ReadToEndAsync();
            while (confirms && !process.HasExited)
            {
                if (File.ReadAllText(Path.Combine(dir, "plan.json")).Contains("\"confirm\""))
                {
                    File.WriteAllText(Path.Combine(dir, "alive"), "2000");
                    break;
                }
                await Task.Delay(50);
            }
            await process.StandardOutput.ReadToEndAsync();
            await process.WaitForExitAsync();
            if ((await error).Trim() is { Length: > 0 } text) Console.WriteLine($"drayver stderr: {text}");
            var saved = "";
            if (File.Exists(Path.Combine(dir, "plan.json")))
            {
                var root = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir, "plan.json"))).RootElement;
                saved = root.GetProperty("phase").GetString()! + (root.TryGetProperty("boot", out var at) ? $"@{at.GetRawText()}" : "") +
                    (root.TryGetProperty("deviceOnline", out var device) && device.GetBoolean() ? "+device" : "");
            }
            var calls = File.Exists(Path.Combine(dir, "calls"))
                ? File.ReadAllLines(Path.Combine(dir, "calls")).Select(l => l.Replace(dir + "/", "")).ToArray()
                : [];
            return (process.ExitCode, saved, calls);
        }

        string[] install = ["/i msi/2000.msi /qn /norestart"], rollback = ["/i msi/1000.msi NETSCHOOLROLLBACK=1 /qn /norestart"];
        async Task Expect(string name, (int Exit, string Phase, string[] Calls) got, int exit, string phase, params string[] calls) =>
            Check.True(got.Exit == exit && got.Phase == phase && got.Calls.SequenceEqual(calls),
                $"drayver: {name} (chiqish {got.Exit}, bosqich {got.Phase}, chaqiruvlar {string.Join(" | ", got.Calls)})");

        await Expect("o'rnatildi va tasdiqlandi", await Run("install", [0], alive: "2000"), 0, "done", [.. install]);
        await Expect("plan.json band: qayta urinib bosqich saqlanadi", await Run("install", [0], alive: "2000", collisions: 3), 0, "done", [.. install]);
        await Expect("plan.json ochilmaydi: cheklangan urinishdan keyin vazifa keyingi yonishga qoladi", await Run("install", [0], alive: "2000", collisions: 1000),
            1, "install", [.. install]);
        await Expect("qurilma belgisi drayver yozuvida saqlanadi", await Run("install", [0], alive: "2000",
            plan: $$"""{"id":"{{Id}}","sequence":{{Next}},"previous":{{Own}},"phase":"install","deviceOnline":true}"""), 0, "done+device", [.. install]);
        await Expect("tasdiq yo'q: N−1 qaytadi, eski urinish belgisi hisobga olinmaydi", await Run("install", [0, 0]), 0, "rolled_back", [.. install, .. rollback]);
        await Expect("boshqa raqam tasdiq emas", await Run("install", [0, 0], alive: "1000"), 0, "rolled_back", [.. install, .. rollback]);
        await Expect("o'rnatish yiqildi: N−1 qaytariladi (o'rnatilgan bo'lsa hech narsa o'zgarmaydi)", await Run("install", [1603, 0]), 0, "rolled_back",
            [.. install, .. rollback]);
        // 3010: vazifa ishga tushgani qayta yuklash bo'ldi degani emas (tez ishga tushirish). Yuklanish vaqti o'zgarguncha kutiladi.
        await Expect("3010: yuklanish vaqti yoziladi", await Run("install", [194]), 0, "reboot@5000", [.. install]);
        await Expect("standart o'quvchi: Unix sekund", await Run("install", [194], current: "wmi"), 0, "reboot@1767254400", [.. install]);
        await Expect("o'sha yuklanish: kutadi", await Run("reboot", [], recorded: "5000"), 0, "reboot@5000");
        await Expect("soat 30 s surildi: yangi yuklanish emas", await Run("reboot", [], current: "5030", recorded: "5000"), 0, "reboot@5000");
        await Expect("vaqt o'qilmaydi: kutadi", await Run("reboot", [], current: "xato", recorded: "5000"), 0, "reboot@5000");
        await Expect("vaqt fayli yo'q: kutadi", await Run("reboot", [], current: null, recorded: "5000"), 0, "reboot@5000");
        await Expect("rejada vaqt yo'q: yoziladi va kutadi", await Run("reboot", []), 0, "reboot@5000");
        await Expect("3010 da vaqt o'qilmadi: reja vaqtsiz kutadi", await Run("install", [194], current: null), 0, "reboot@null", [.. install]);
        await Expect("yangi yuklanish: eski tasdiq hisobga olinmaydi", await Run("reboot", [0], current: "9000", recorded: "5000"), 0, "rolled_back", [.. rollback]);
        await Expect("yangi yuklanishdan keyin tasdiq", await Run("reboot", [], confirms: true, current: "9000", recorded: "5000"), 0, "done");
        await Expect("qaytishda 3010: vaqt yoziladi", await Run("rollback", [194]), 0, "rollback@5000", [.. rollback]);
        await Expect("qaytish, o'sha yuklanish: buyruq qayta berilmaydi", await Run("rollback", [0], recorded: "5000"), 0, "rollback@5000");
        await Expect("qaytish, vaqt yozilmagan: buyruqsiz yoziladi", await Run("rollback", [0], recorded: "null"), 0, "rollback@5000");
        await Expect("qaytish, yangi yuklanish", await Run("rollback", [0], current: "9000", recorded: "5000"), 0, "rolled_back", [.. rollback]);
        await Expect("boshqa o'rnatish ketyapti: kutib qayta", await Run("install", [82, 82, 0], alive: "2000"), 0, "done", [.. install, .. install, .. install]);
        await Expect("elektr uzilgan (confirm): tasdiq bor", await Run("confirm", [0]), 0, "done");
        await Expect("elektr uzilgan (rollback): qayta bajariladi", await Run("rollback", [0]), 0, "rolled_back", [.. rollback]);
        await Expect("qaytish bir marta yiqildi: shu yurishda qayta", await Run("rollback", [1, 0]), 0, "rolled_back", [.. rollback, .. rollback]);
        await Expect("qaytish qayta-qayta yiqildi: cheklangan urinishdan keyin vazifa qoladi", await Run("rollback", [1, 1, 1, 1, 1, 1, 1, 1]), 1, "rollback",
            [.. rollback, .. rollback, .. rollback, .. rollback, .. rollback]);
        // O'chirish (uninstall) reja faylini oladi: drayver uni qayta yozmaydi va hech narsa o'rnatmaydi.
        await Expect("tasdiq kutilayotganda reja o'chirildi", await Run("install", [0], during: "(sleep 1; rm -f $DIR/plan.json) >/dev/null 2>&1 &"), 0, "",
            [.. install]);
        await Expect("band msiexec kutilayotganda reja o'chirildi", await Run("install", [82, 0], during: "rm -f $DIR/plan.json"), 0, "", [.. install]);
        await Expect("qaytish urinishi orasida reja o'chirildi", await Run("rollback", [1, 0], during: "rm -f $DIR/plan.json"), 0, "", [.. rollback]);
        await Expect("reja yo'q", await Run("", [0]), 0, "");
        await Expect("yaroqsiz raqam buyruqqa tushmaydi",
            await Run("install", [0], plan: """{"id":"x","sequence":"2000 /x","previous":1000,"phase":"install"}"""), 0, "install");
    }

    private static void LockPolicy()
    {
        const string loaded = "S-1-5-21-1-2-3-1001", unloaded = "S-1-5-21-1-2-3-1002", broken = "S-1-5-21-1-2-3-1003";
        const string system = @"Software\Microsoft\Windows\CurrentVersion\Policies\System", explorer = @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";
        var hives = new UninstallChecks.FakeHives();
        hives.Unloaded.Add(unloaded);
        var values = hives.Registry.Values;
        foreach (var sid in new[] { loaded, unloaded })
        {
            foreach (var name in new[] { "DisableTaskMgr", "DisableLockWorkstation", "DisableChangePassword" }) values[$@"HKU\{sid}\{system}\{name}"] = 1;
            values[$@"HKU\{sid}\{explorer}\NoLogoff"] = 1;
            values[$@"HKU\{sid}\{explorer}\NoWinKeys"] = 1;
            values[$@"HKU\{sid}\{explorer}\NoRun"] = 1;
        }
        values[$@"HKU\{loaded}\{system}\DisableTaskMgr"] = 0;
        LegacyLockPolicy.Clean(hives.Registry, hives, [loaded, "..\\evil", unloaded]);
        Check.Eq(string.Join(' ', values.Keys.Where(k => k.Contains(loaded)).Select(k => k[(k.LastIndexOf('\\') + 1)..]).Order(StringComparer.Ordinal)),
            "DisableTaskMgr NoRun", "faqat Electron yozgan 1 qiymatlari o'chadi");
        Check.Eq(values.Keys.Count(k => k.Contains(unloaded)), 1, "kirmagan foydalanuvchining hive'i yuklab tozalanadi");
        Check.True(hives.Calls.Contains($"load {unloaded}/NTUSER.DAT"), "hive yuklandi");

        hives = new UninstallChecks.FakeHives { ProfileError = new IOException("profil .bak") };
        hives.Unloaded.Add(broken);
        hives.Registry.Values[$@"HKU\{loaded}\{system}\DisableTaskMgr"] = 1;
        Check.Throws<IOException>(() => LegacyLockPolicy.Clean(hives.Registry, hives, [broken, loaded]), "bitta profil yiqilsa xato qaytadi");
        Check.Eq(hives.Registry.Values.Count, 0, "qolgan foydalanuvchilar baribir tozalanadi");
    }

    // O'tishdan oldingi tekshiruv: helper shaxsi o'qiladi va sog'lom hub shu CA bilan javob beradi, so'rov imzosiz.
    private static async Task Reachable()
    {
        var ca = TestCa.Create("update-ca");
        // NestJS va Go hub imzosiz so'rovga qaytaradigan javob.
        var unsigned = TestReply.Json(401, """{"error":{"code":"unauthenticated","message":"x"}}""");
        var reply = unsigned;
        var healthy = TestReply.Json(200, """{"status":"ok","db":"ok","mesh":"down","central":"disabled"}""");
        var health = healthy;
        await using var server = new TestHub(ca.Issue("localhost"), r => r.Path == "/api/v1/healthz" ? health : reply);
        var dir = Temp();
        File.WriteAllText(Path.Combine(dir, "device.json"), $$"""{"hubOrigin":"{{server.Origin.GetLeftPart(UriPartial.Authority)}}","deviceId":"{{Id}}"}""");
        File.WriteAllText(Path.Combine(dir, "helper.key"), DeviceKey.Generate().Key.ToPem());
        var clock = new FakeClock();
        using var hub = new HelperHub(dir, () => true, clock);
        File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), TestCa.Create("begona").Pem);
        Check.True(!await hub.ReachableAsync(), "begona CA: yetilmadi");
        File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), ca.Pem);
        Check.True(await hub.ReachableAsync(), "hub javobi (401) yetarli");
        Check.True(server.Requests.Count == 2 && !server.Seen.Any(r => r.Headers.Keys.Any(k => k.StartsWith("x-ns-signature", StringComparison.Ordinal))),
            "healthz va lock-state, ikkalasi imzosiz");
        // Keyingi qadam Go helper'ni o'chiradi (qaytarib bo'lmaydi): boshqa har qanday javobda kutiladi.
        foreach (var (answer, reached, name) in new[]
        {
            (TestReply.Json(200, "{}"), false, "2xx (haqiqiy hub imzosizga bermaydi)"),
            (TestReply.Json(404, """{"error":{"code":"not_found","message":"x"}}"""), false, "404"),
            (TestReply.Json(500, """{"error":{"code":"internal","message":"x"}}"""), false, "500"),
            (new TestReply(502, "Bad Gateway"u8.ToArray()), false, "502 (proksi)"),
            (TestReply.Json(503, """{"error":{"code":"upstream_unavailable","message":"x"}}"""), false, "503"),
            (TestReply.Json(429, """{"error":{"code":"rate_limited","message":"x"}}"""), false, "429"),
            (new TestReply(302, []), false, "302"),
            (TestReply.Json(403, """{"error":{"code":"scope_denied","message":"x"}}"""), false, "403"),
            (new TestReply(401, "Authorization Required"u8.ToArray()), false, "hubniki bo'lmagan 401"),
        })
        {
            reply = answer;
            Check.Eq(await hub.ReachableAsync(), reached, "hub javobi " + name);
        }
        reply = unsigned;
        // healthz ham 200 bo'lishi shart: lock-state 401 ni hub bazasiz ham qaytaradi.
        foreach (var (answer, name) in new[]
        {
            (TestReply.Json(503, """{"status":"degraded","db":"down","mesh":"disabled","central":"disabled"}"""), "503 (baza o'chgan)"),
            (TestReply.Json(500, "{}"), "500"),
            (TestReply.Json(404, """{"error":{"code":"not_found","message":"x"}}"""), "404"),
            (TestReply.Json(429, "{}"), "429"),
            (new TestReply(204, []), "204"),
            (unsigned, "401 unauthenticated"),
        })
        {
            health = answer;
            Check.True(!await hub.ReachableAsync(), "healthz " + name + ": kutiladi");
        }
        health = healthy;
        File.Delete(Path.Combine(dir, "helper.key"));
        await Check.ThrowsAsync<FileNotFoundException>(() => hub.ReachableAsync(), "kalit yo'q: istisno (o'tish boshlanmaydi)");
    }
}
