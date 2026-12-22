using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Task 15 (D08): qurilma kaliti tomonidagi veb siyosati. Companion `policy-sync.test.ts` va `web-pipe.test.ts` ko'chirilgan.
internal static class WebChecks
{
    private static readonly string H1 = new('1', 64), H2 = new('2', 64), HL = new('a', 64);
    private const string LessonId = "7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a";

    public static async Task RunAsync()
    {
        await Sync();
        Report();
        await Pipe();
    }

    private static string Device(int org, string hash, string lesson = "null", string blocked = """["bad.com"]""") =>
        $$$$$"""{"baseline":{"revision":{"org":{{{{{org}}}}},"site":0},"hash":"{{{{{hash}}}}}","document":{"web":{"blocked":{{{{{blocked}}}}}},"browser":{"managed":false,"incognito":"allowed","devTools":"allowed"},"os":{}}},"lesson":{{{{{lesson}}}}}}""";

    private static string Lesson(int version = 1, string mode = "allowlist") =>
        $$$$$"""{"lessonId":"{{{{{LessonId}}}}}","version":{{{{{version}}}}},"hash":"{{{{{HL}}}}}","document":{"schemaVersion":1,"web":{"mode":"{{{{{mode}}}}}","patterns":["docs.example.com"]}},"leaseSeconds":120}""";

    private static PolicyHint Hint(long org, long? lesson = null) =>
        new(new BaselineRevision(org, 0), lesson is { } version ? new LessonRevision(LessonId, version) : null);

    private static ExtensionReport Applied(string browser, string? baseline, string? lesson = null) => new(browser, "1.0.0", baseline, lesson);

    private sealed class Rig : IDisposable
    {
        public readonly FakeClock Clock = new() { MonotonicMs = 1_000 };
        public readonly string Dir = Directory.CreateTempSubdirectory("web-").FullName;
        public string? Served = Device(1, H1);
        public int Fetches, Changes;
        public bool SendFails;
        public readonly List<string> Receipts = [];
        public string Cache => Path.Combine(Dir, "policy-baseline.json");

        public PolicySync Make()
        {
            var sync = new PolicySync(
                _ =>
                {
                    Fetches++;
                    return Served is { } body ? Task.FromResult(Encoding.UTF8.GetBytes(body)) : Task.FromException<byte[]>(new IOException("offline"));
                },
                (body, _) =>
                {
                    if (SendFails) return Task.FromException(new IOException("offline"));
                    Receipts.Add(Encoding.UTF8.GetString(body));
                    return Task.CompletedTask;
                }, Cache, Clock);
            sync.Changed += () => Changes++;
            return sync;
        }

        public void Dispose() => Directory.Delete(Dir, true);
    }

    private static JsonElement Push(PolicySync sync)
    {
        var line = sync.Push();
        Check.True(line[^1] == (byte)'\n' && Array.IndexOf(line, (byte)'\n') == line.Length - 1, "push bitta qator");
        using var json = JsonDocument.Parse(line);
        return json.RootElement.Clone();
    }

    private static async Task Sync()
    {
        using (var rig = new Rig())
        {
            var sync = rig.Make();
            await sync.OnHintAsync(null);
            Check.Eq(rig.Fetches, 0, "ishorasiz (eski hub) hech narsa olinmaydi");
            Check.True(Push(sync).GetProperty("baseline").ValueKind == JsonValueKind.Null, "siyosatsiz push: baseline null");
            await sync.OnHintAsync(Hint(1));
            await sync.OnHintAsync(Hint(1));
            Check.Eq(rig.Fetches, 1, "siyosat faqat ishora o'zgarganda olinadi");
            rig.Served = Device(2, H2);
            await sync.OnHintAsync(Hint(2));
            var push = Push(sync);
            Check.True(rig.Fetches == 2 && push.GetProperty("type").GetString() == "policy" && push.GetProperty("baseline").GetProperty("hash").GetString() == H2 &&
                push.GetProperty("baseline").GetProperty("blocked")[0].GetString() == "bad.com" &&
                push.GetProperty("baseline").GetProperty("revision").GetProperty("org").GetInt32() == 2, "yangi revision push'ga yetadi");

            var restarted = rig.Make();
            var again = Push(restarted);
            Check.True(again.GetProperty("baseline").GetProperty("hash").GetString() == H2 && again.GetProperty("lesson").ValueKind == JsonValueKind.Null && rig.Fetches == 2,
                "bazaviy qatlam policy-baseline.json dan oflayn tiklanadi");

            rig.Served = null;
            await Check.ThrowsAsync<IOException>(() => restarted.OnHintAsync(Hint(3)), "hub o'chiq: xato chaqiruvchiga");
            Check.Eq(Push(restarted).GetProperty("baseline").GetProperty("hash").GetString(), H2, "keshdagi siyosat qoladi");
            foreach (var bad in new[]
            {
                Device(3, "zz"), Device(3, H1, Lesson(mode: "all")), Device(3, H1, blocked: """["http://x.com"]"""), "{", """{"baseline":{}}""",
            })
            {
                rig.Served = bad;
                await Check.ThrowsAsync<InvalidDataException>(() => restarted.OnHintAsync(Hint(3)), "yaroqsiz javob rad etiladi");
            }
            Check.Eq(Push(restarted).GetProperty("baseline").GetProperty("hash").GetString(), H2, "yaroqsiz javob keshni buzmaydi");
        }

        using (var rig = new Rig { Served = Device(1, H1, Lesson()) })
        {
            var sync = rig.Make();
            await sync.OnHintAsync(Hint(1, 1));
            Check.Eq(Push(sync).GetProperty("lesson").GetProperty("expiresInMs").GetInt64(), 120_000L, "dars lease'i 120 s");
            rig.Clock.Advance(60_000);
            var changes = rig.Changes;
            await sync.OnHintAsync(Hint(1, 1));
            Check.True(rig.Fetches == 1 && rig.Changes == changes + 1 && Push(sync).GetProperty("lesson").GetProperty("expiresInMs").GetInt64() == 120_000,
                "bir xil ishora lease'ni yangilaydi va extension'ga push qiladi");
            rig.Clock.WallMs += 3_600_000; // devor soati lease'ga ta'sir qilmaydi
            rig.Clock.Advance(119_000);
            await sync.Tick();
            Check.Eq(Push(sync).GetProperty("lesson").GetProperty("expiresInMs").GetInt64(), 1_000L, "lease monoton soatda");
            rig.Clock.Advance(1_000);
            changes = rig.Changes;
            await sync.Tick();
            Check.True(Push(sync).GetProperty("lesson").ValueKind == JsonValueKind.Null && rig.Changes == changes + 1, "lease tugasa dars qatlami ketadi");

            await sync.OnHintAsync(Hint(1, 1));
            await sync.OnHintAsync(Hint(1));
            Check.True(Push(sync).GetProperty("lesson").ValueKind == JsonValueKind.Null, "ishora darsni olib tashlasa darhol ketadi");
            Check.True(Push(rig.Make()).GetProperty("lesson").ValueKind == JsonValueKind.Null, "dars qatlami restartdan keyin tiklanmaydi");
        }

        using (var rig = new Rig())
        {
            var sync = rig.Make();
            await sync.OnHintAsync(Hint(1));
            await sync.Tick();
            Check.Eq(rig.Receipts[^1], $$$$$"""{"layer":"baseline","revision":{"org":1,"site":0},"hash":"{{{{{H1}}}}}","rules":{"web.blocked":{"state":"failed","code":"extension_missing"}}}""",
                "extension yo'q: failed/extension_missing");
            sync.OnReport(Applied("chrome", H2));
            var before = rig.Receipts.Count;
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, before, "eski hash: receipt kutadi");
            sync.OnReport(Applied("chrome", H1));
            await sync.Tick();
            Check.True(rig.Receipts[^1].EndsWith("\"rules\":{\"web.blocked\":{\"state\":\"applied\"}}}", StringComparison.Ordinal), "joriy hash: applied");
            var sent = rig.Receipts.Count;
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, sent, "o'zgarmagan receipt qayta yuborilmaydi");
            rig.Clock.Advance(30_000);
            sync.OnReport(Applied("chrome", H1));
            rig.Clock.Advance(31_000);
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, sent + 1, "60 s da receipt yangilanadi");

            sync.OnReport(Applied("edge", H1));
            Check.True(sync.WebFilter == WebFilterFact.Available, "hisobot bor: web.filter available");
            rig.Clock.Advance(60_001);
            Check.True(sync.WebFilter == WebFilterFact.RequiresSetup, "60 s dan eski hisobot: requires_setup");
            await sync.Tick();
            Check.True(rig.Receipts[^1].Contains("extension_missing", StringComparison.Ordinal), "eskirgan tasdiq: yana extension_missing");

            rig.SendFails = true;
            sync.OnReport(Applied("chrome", H1));
            sync.OnReport(Applied("edge", H1));
            sent = rig.Receipts.Count;
            await sync.Tick();
            rig.SendFails = false;
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, sent, "yuborish yiqilsa 5 s kutiladi");
            rig.Clock.Advance(5_000);
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, sent + 1, "so'ng qayta yuboriladi");
        }

        using (var rig = new Rig())
        {
            var sync = rig.Make();
            await sync.OnHintAsync(Hint(1));
            sync.OnReport(Applied("chrome", H1));
            sync.OnReport(Applied("edge", H2));
            await sync.Tick();
            Check.Eq(rig.Receipts.Count, 0, "bitta brauzer eski qoidada: applied emas");
            sync.OnReport(Applied("edge", H1));
            await sync.Tick();
            Check.True(rig.Receipts.Count == 1 && rig.Receipts[0].Contains("applied", StringComparison.Ordinal), "hamma brauzer tasdiqlagach applied");
        }

        using (var rig = new Rig { Served = Device(1, H1, Lesson()) })
        {
            var sync = rig.Make();
            await sync.OnHintAsync(Hint(1, 1));
            sync.OnReport(Applied("edge", H1, HL));
            await sync.Tick();
            Check.True(rig.Receipts.Contains($$$$$"""{"layer":"lesson","lessonId":"{{{{{LessonId}}}}}","version":1,"hash":"{{{{{HL}}}}}","rules":{"web.lesson":{"state":"applied"}}}"""),
                "dars receipt'i");
        }
    }

    private static void Report()
    {
        var good = $$$$$"""{"type":"applied","browser":"chrome","extensionVersion":"1.2.3","baselineHash":"{{{{{H1}}}}}","lessonHash":null}""";
        static ExtensionReport? Parse(string text) => ExtensionReport.Parse(Encoding.UTF8.GetBytes(text));
        Check.Eq(Parse(good), new ExtensionReport("chrome", "1.2.3", H1, null), "extension hisoboti o'qiladi");
        foreach (var (bad, what) in new[]
        {
            ("not json", "JSON emas"), ("[]", "massiv"), ("null", "null"), (good.Replace("\"applied\"", "\"hello\""), "turi"),
            (good.Replace("\"chrome\"", "\"firefox\""), "brauzer"), (good.Replace("1.2.3", "1.x"), "versiya"), (good.Replace(H1, "ZZ"), "hash"),
            (good.Replace(",\"lessonHash\":null", ""), "maydon yetishmaydi"), (good.Replace("\"type\"", "\"extra\":1,\"type\""), "ortiqcha maydon"),
            (good.Replace("\"chrome\"", "7"), "son"), (good + "x", "ortidan matn"),
        })
            Check.True(Parse(bad) == null, "yaroqsiz hisobot rad etiladi: " + what);
        Check.True(ExtensionReport.Parse(new byte[] { 0xff, 0xfe, (byte)'{' }) == null, "UTF-8 emas rad etiladi");
    }

    // Ikki uchli TCP juftligi (quvur o'rnida): sinov Linux konteynerida ham yuradi.
    private static async Task<(Stream Server, Stream Client)> PairAsync()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var client = new TcpClient();
        var connecting = client.ConnectAsync((IPEndPoint)listener.LocalEndpoint);
        var server = await listener.AcceptTcpClientAsync();
        await connecting;
        return (server.GetStream(), client.GetStream());
    }

    private static async Task<string?> ReadLineAsync(Stream stream)
    {
        var line = new MemoryStream();
        var one = new byte[1];
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        for (;;)
        {
            try
            {
                if (await stream.ReadAsync(one, limit.Token) == 0) return null;
            }
            catch (IOException) { return null; }
            if (one[0] == '\n') return Encoding.UTF8.GetString(line.ToArray());
            line.WriteByte(one[0]);
        }
    }

    // Hech qachon tugamaydigan yozuv: o'qimayotgan mijoz.
    private sealed class Stuck : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => 0;
        public override long Position { get; set; }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => 0;
        public override void SetLength(long value) { }
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            await Task.Delay(Timeout.Infinite, ct);
            return 0;
        }
        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default) => await Task.Delay(Timeout.Infinite, ct);
    }

    private static async Task Pipe()
    {
        using var rig = new Rig();
        var sync = rig.Make();
        await sync.OnHintAsync(Hint(1));
        var timeout = TimeSpan.FromSeconds(5);
        using var stop = new CancellationTokenSource();

        var (server, client) = await PairAsync();
        var serving = WebPipe.ServeAsync(server, sync, null, timeout, stop.Token);
        Check.True((await ReadLineAsync(client))!.Contains(H1, StringComparison.Ordinal), "ulanganda joriy siyosat beriladi");
        rig.Served = Device(2, H2);
        await sync.OnHintAsync(Hint(2));
        Check.True((await ReadLineAsync(client))!.Contains(H2, StringComparison.Ordinal), "o'zgarish push qilinadi");
        var report = $$$$$"""{"type":"applied","browser":"chrome","extensionVersion":"1.0.0","baselineHash":"{{{{{H2}}}}}","lessonHash":null}""" + "\n";
        // Ikki bo'lakda va bitta paketda ikki qator.
        await client.WriteAsync(Encoding.UTF8.GetBytes(report[..10]));
        await Task.Delay(20);
        await client.WriteAsync(Encoding.UTF8.GetBytes(report[10..] + report.Replace("chrome", "edge")));
        await Checks.Eventually(() => sync.WebFilter == WebFilterFact.Available, "hisobot PolicySync'ga yetadi");
        await sync.Tick();
        Check.True(rig.Receipts[^1].Contains("applied", StringComparison.Ordinal), "hisobotdan keyin applied");
        await client.WriteAsync("{\"type\":\"applied\"}\n"u8.ToArray());
        await serving.WaitAsync(timeout);
        Check.True(true, "noto'g'ri xabar ulanishni yakunlaydi");

        (server, client) = await PairAsync();
        serving = WebPipe.ServeAsync(server, sync, null, timeout, stop.Token);
        var flood = new byte[WebPipe.MaxLineBytes + 2];
        flood.AsSpan().Fill((byte)'x');
        var writing = Task.Run(async () =>
        {
            try { await client.WriteAsync(flood); }
            catch (IOException) { }
        });
        await serving.WaitAsync(timeout);
        Check.True(true, "1 MiB dan uzun qator ulanishni yakunlaydi");
        server.Dispose();
        await writing;

        var fresh = new Rig();
        var strict = fresh.Make();
        (server, client) = await PairAsync();
        serving = WebPipe.ServeAsync(server, strict, "chrome", timeout, stop.Token);
        await client.WriteAsync(Encoding.UTF8.GetBytes(report.Replace("chrome", "edge")));
        await serving.WaitAsync(timeout);
        Check.True(strict.WebFilter == WebFilterFact.RequiresSetup, "boshqa brauzer nomidan hisobot qabul qilinmaydi");
        fresh.Dispose();

        serving = WebPipe.ServeAsync(new Stuck(), sync, null, TimeSpan.FromMilliseconds(100), stop.Token);
        await serving.WaitAsync(timeout);
        Check.True(true, "o'qimayotgan mijoz yozuv muddatidan keyin uziladi");

        (server, client) = await PairAsync();
        serving = WebPipe.ServeAsync(server, sync, null, timeout, stop.Token);
        await ReadLineAsync(client);
        await stop.CancelAsync();
        await serving.WaitAsync(timeout);
        Check.True(true, "to'xtash ulanishni yakunlaydi");
    }
}
