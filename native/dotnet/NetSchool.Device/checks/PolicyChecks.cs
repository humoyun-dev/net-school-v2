using System.Text;
using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Go `service/policy_test.go` ning OS holatlari va `hub.ParseBaselinePolicy`.
internal static partial class OsChecks
{
    internal sealed class FakePolicyHub : IPolicyHub
    {
        public string Body = "";
        public Exception? PolicyError, ReceiptError;
        public int Fetches;
        public List<string> Receipts = [];
        public TaskCompletionSource<byte[]>? Held;

        public Task<byte[]> PolicyAsync()
        {
            Fetches++;
            if (Held is { } held) return held.Task;
            return PolicyError is { } e ? Task.FromException<byte[]>(e) : Task.FromResult(Encoding.UTF8.GetBytes(Body));
        }

        public Task ReceiptAsync(byte[] body)
        {
            if (ReceiptError is { } e) return Task.FromException(e);
            Receipts.Add(Encoding.UTF8.GetString(body));
            return Task.CompletedTask;
        }
    }

    private static readonly string Hash = new('a', 64), OtherHash = new('b', 64);

    private static string Policy(string hash, string os, int org = 1, string suspension = "null") =>
        $$$$$"""{"baseline":{"revision":{"org":{{{{{org}}}}},"site":0},"hash":"{{{{{hash}}}}}","document":{"web":{"blocked":[]},"browser":{"managed":false,"incognito":"allowed","devTools":"allowed"},"os":{{{{{os}}}}}}},"extensions":{"chrome":null,"edge":null},"appBlockSuspension":{{{{{suspension}}}}}}""";

    private const string AllOn = """{"standardUser":true,"blockAppInstall":true,"lockWallpaper":true}""";

    internal sealed class PolicyRig : IDisposable
    {
        public readonly EngineRig Os = new();
        public readonly FakePolicyHub Hub = new() { Body = Policy(Hash, AllOn) };
        public readonly FakeClock Clock = new();
        public ConsoleUser? User = Student;
        public Exception? ConsoleError;
        public OsPolicyAgent Agent = null!;
        public BrowserPolicy? Browser;
        public (uint, string)? Session = (1, Alice);
        public string Cache => Path.Combine(Os.Dir, "baseline.json");
        public PolicyRig() => Restart();
        public void Restart() => Agent = new OsPolicyAgent(Hub, Os.Engine, _ => ConsoleError is { } e ? throw e : User!, Cache, Clock, Os.Log.Add, browser: Browser);
        // Fondagi konsol tekshiruvi tugaguncha bir necha qadam.
        public void Step(long advance = 0)
        {
            Clock.Advance(advance);
            for (var i = 0; i < 3; i++)
            {
                Agent.Step(Session);
                Thread.Sleep(20);
            }
        }
        public string Last => Hub.Receipts[^1];
        public void Dispose() => Os.Dispose();
    }

    private static void PolicyParsing(JsonElement vectors)
    {
        foreach (var item in vectors.GetProperty("policy").EnumerateArray())
        {
            var parsed = HelperPolicy.Parse(Encoding.UTF8.GetBytes(item.GetProperty("raw").GetString()!));
            var go = item.GetProperty("os");
            var allowed = go.GetProperty("allowedApps").ValueKind == JsonValueKind.Null ? [] : go.GetProperty("allowedApps").Deserialize<List<AllowedApp>>(Web)!;
            Check.True(parsed.Os.StandardUser == go.GetProperty("standardUser").GetBoolean() && parsed.Os.BlockAppInstall == go.GetProperty("blockAppInstall").GetBoolean() &&
                parsed.Os.LockWallpaper == go.GetProperty("lockWallpaper").GetBoolean() && parsed.Os.AllowedApps.SequenceEqual(allowed) &&
                parsed.DroppedApps == item.GetProperty("dropped").GetInt32(), $"siyosat os bo'limi Go bilan bir xil ({allowed.Count} istisno)");
        }
        HelperPolicy Parse(string text) => HelperPolicy.Parse(Encoding.UTF8.GetBytes(text));
        var image = $$$$$"""{"standardUser":false,"blockAppInstall":false,"lockWallpaper":true,"wallpaperImage":{"sha256":"{{{{{OtherHash}}}}}","contentType":"image/png","size":10}}""";
        Check.Eq(Parse(Policy(Hash, image)).Image, new WallpaperImage(OtherHash, "image/png", 10), "maktab rasmi o'qiladi");
        foreach (var bad in new[] { image.Replace(OtherHash, "..\\\\x"), image.Replace("image/png", "image/gif"), image.Replace(":10}", ":0}"), image.Replace(":10}", ":10485761}") })
            Check.True(Parse(Policy(Hash, bad)).Image == null, "yaroqsiz rasm tashlanadi (fayl nomi bo'lmaydi)");
        var suspension = """{"id":"0197b1e4-0000-7000-8000-000000000001","remainingSeconds":43200}""";
        Check.Eq(Parse(Policy(Hash, AllOn, suspension: suspension)).Suspension, new Suspension("0197b1e4-0000-7000-8000-000000000001", 43200), "istisno o'qiladi");
        foreach (var (bad, what) in new[]
        {
            (Policy("zz", AllOn), "hash"), (Policy(Hash, AllOn, -1), "revision"), (Policy(Hash, "null"), "os null"),
            (Policy(Hash, AllOn).Replace("\"os\":", "\"x\":"), "os yo'q"), (Policy(Hash, """{"standardUser":"yes"}"""), "turi"),
            (Policy(Hash, AllOn, suspension: suspension.Replace("43200", "43201")), "istisno muddati"),
            (Policy(Hash, AllOn, suspension: """{"id":"x","remainingSeconds":5}"""), "istisno ID"), ("{", "buzuq"),
        })
            Check.Throws<InvalidDataException>(() => Parse(bad), "yaroqsiz siyosat rad etiladi: " + what);
    }

    private static void PolicyAgent()
    {
        using (var rig = new PolicyRig())
        {
            Check.True(rig.Agent.Wallpaper == null, "siyosat olinmaguncha oboi holati noma'lum");
            rig.Step();
            Check.Eq(rig.Last, $$$$$"""{"layer":"baseline","revision":{"org":1,"site":0},"hash":"{{{{{Hash}}}}}","rules":{"os.standardUser":{"state":"applied"},"os.blockAppInstall":{"state":"applied"},"os.lockWallpaper":{"state":"applied"}}}""",
                "birinchi receipt (faqat os.*, drift emas)");
            Check.Eq(rig.Agent.Wallpaper, new WallpaperState(true, null), "oboi holati");
            Check.True(File.ReadAllText(rig.Cache) == rig.Hub.Body, "hub javobi baytma-bayt keshlanadi");
            rig.Step(60_000);
            Check.Eq(rig.Hub.Receipts.Count, 1, "o'zgarmagan natija qayta yuborilmaydi");
            rig.Os.Wall.Changed = true;
            rig.Step(60_000);
            Check.True(rig.Last.Contains("\"repaired\":[\"os.lockWallpaper\"]"), "drift repaired bilan yuboriladi");
            rig.Os.Wall.Changed = false;
            rig.Step(300_000);
            Check.True(rig.Hub.Receipts.Count == 3 && !rig.Last.Contains("repaired"), "300 s da qayta yuboriladi, repaired bir marta");
            Check.Eq(rig.Hub.Fetches, 2, "ishorasiz siyosat 300 s da qayta olinadi");

            rig.Agent.Hint(new BaselineRevision(1, 0), null);
            rig.Step(1_000);
            Check.Eq(rig.Hub.Fetches, 2, "o'sha revision: qayta olinmaydi");
            rig.Hub.Body = Policy(OtherHash, """{"standardUser":false,"blockAppInstall":false,"lockWallpaper":false}""", 2);
            rig.Os.Apps.Calls.Clear();
            rig.Os.Wall.Calls.Clear();
            rig.Agent.Hint(new BaselineRevision(2, 0), null);
            rig.Step(1_000);
            Check.Eq(rig.Last, $$$$$"""{"layer":"baseline","revision":{"org":2,"site":0},"hash":"{{{{{OtherHash}}}}}","rules":{}}""", "yangi siyosat darhol qo'llanadi");
            Check.True(rig.Os.Apps.Calls.Contains("restore") && rig.Os.Wall.Calls.Contains("unlockAll"), "o'chirilgan qoidalar qaytariladi");
            Check.Eq(rig.Agent.Wallpaper, new WallpaperState(false, null), "oboi qulfi o'chdi");
        }

        using (var rig = new PolicyRig())
        {
            rig.Step();
            rig.Hub.PolicyError = new IOException("hub yo'q");
            var fetches = rig.Hub.Fetches;
            rig.Restart();
            rig.Os.Apps.Calls.Clear();
            rig.Step();
            Check.True(rig.Os.Apps.Calls.Contains("apply") && rig.Agent.Wallpaper is { Lock: true }, "oflayn: keshdagi siyosat amalda");
            Check.Eq(rig.Hub.Fetches, fetches + 1, "olish xatosi");
            rig.Step(10_000);
            Check.Eq(rig.Hub.Fetches, fetches + 1, "30 s dan oldin qayta urinilmaydi");
            rig.Step(20_000);
            Check.Eq(rig.Hub.Fetches, fetches + 2, "30 s da qayta urinish");
        }

        using (var rig = new PolicyRig())
        {
            const string id = "0197b1e4-0000-7000-8000-000000000001";
            rig.Step();
            rig.Hub.Body = Policy(Hash, AllOn, suspension: $$$$$"""{"id":"{{{{{id}}}}}","remainingSeconds":120}""");
            rig.Agent.Hint(new BaselineRevision(1, 0), id);
            rig.Step(1_000);
            Check.True(rig.Last.Contains("\"os.blockAppInstall\":{\"state\":\"failed\",\"code\":\"suspended\"}"), "istisno: taqiq olib turiladi");
            var fetches = rig.Hub.Fetches;
            rig.Agent.Hint(new BaselineRevision(1, 0), id);
            rig.Step(121_000);
            Check.True(rig.Last.Contains("\"os.blockAppInstall\":{\"state\":\"applied\"}") && rig.Hub.Fetches == fetches,
                "muddat tugagach hub'siz ham qaytadi, eski ishora uni tiriltirmaydi");
            rig.Restart();
            rig.Hub.PolicyError = new IOException("hub yo'q");
            rig.Os.Apps.Calls.Clear();
            rig.Step();
            Check.True(!rig.Os.Apps.Calls.Contains("suspend"), "keshdagi istisno restartdan keyin tiklanmaydi");
        }

        using (var rig = new PolicyRig())
        {
            const string id = "0197b1e4-0000-7000-8000-000000000002";
            rig.Hub.Body = Policy(Hash, AllOn, suspension: $$$$$"""{"id":"{{{{{id}}}}}","remainingSeconds":3600}""");
            rig.Step();
            rig.Agent.Hint(new BaselineRevision(1, 0), null);
            rig.Step(1_000);
            Check.True(rig.Last.Contains("\"os.blockAppInstall\":{\"state\":\"applied\"}"), "istisno bekor qilinsa darhol qaytadi");
        }

        using (var rig = new PolicyRig())
        {
            rig.User = null;
            rig.ConsoleError = new UnauthorizedAccessException("token");
            rig.Step();
            Check.True(rig.Last.Contains("\"os.standardUser\":{\"state\":\"failed\",\"code\":\"detect_failed\"}"), "konsol aniqlanmadi: detect_failed");
            rig.ConsoleError = null;
            rig.User = Admin with { Sid = Alice };
            rig.Step(60_000);
            Check.True(rig.Last.Contains("\"os.standardUser\":{\"state\":\"failed\",\"code\":\"user_is_admin\"}") && !rig.Last.Contains("repaired"),
                "aniqlash xatosidan keyingi birinchi yozuv drift emas");
            rig.Session = null;
            rig.Step(1_000);
            Check.True(rig.Last.Contains("user_is_admin"), "chiqib ketgach oxirgi natija");
        }

        using (var rig = new PolicyRig())
        {
            rig.Os.Apps.Result = null;
            rig.Step();
            Check.Eq(rig.Hub.Receipts.Count, 0, "AppLocker tekshirilguncha receipt yuborilmaydi");
            rig.Os.Apps.Result = RuleResult.Applied;
            rig.Step();
            Check.Eq(rig.Hub.Receipts.Count, 1, "natija kelgach yuboriladi");
        }

        using (var rig = new PolicyRig())
        {
            rig.Hub.ReceiptError = new IOException("503");
            rig.Step();
            rig.Hub.ReceiptError = null;
            rig.Step(1_000);
            Check.Eq(rig.Hub.Receipts.Count, 0, "yiqilgan receipt 5 s kutadi");
            rig.Step(5_000);
            Check.Eq(rig.Hub.Receipts.Count, 1, "5 s dan keyin qayta yuboriladi");
        }

        using (var rig = new PolicyRig())
        {
            rig.Hub.Held = new TaskCompletionSource<byte[]>();
            rig.Step();
            for (var i = 0; i < 3; i++) rig.Agent.Hint(new BaselineRevision(1, 0), null);
            rig.Hub.Held.SetResult(Encoding.UTF8.GetBytes(rig.Hub.Body));
            rig.Hub.Held = null;
            rig.Step();
            Check.Eq(rig.Hub.Fetches, 1, "yo'ldagi so'rov paytidagi ishoralar ortiqcha so'rov qilmaydi");
        }
    }
}
