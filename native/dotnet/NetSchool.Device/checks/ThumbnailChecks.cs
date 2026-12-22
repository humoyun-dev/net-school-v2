using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using NetSchool.Device;

// `thumbnails.test.ts` holatlari. Soxta soket bilan mantiq, `WsHub` bilan haqiqiy `ClientWebSocket` (imzolangan handshake,
// biriktirilgan CA, yopish kodlari). Vaqtlar kichraytirilgan (`ThumbnailOptions`), shuning uchun real vaqtda ishlaydi.
internal sealed class FixedRandom(double value) : Random
{
    public override double NextDouble() => value;
}

internal sealed class FakeThumbSocket : IThumbnailSocket
{
    private readonly TaskCompletionSource<int?> _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly List<byte[]> _sent = [];

    public bool FailConnect { get; set; }
    // Berilsa SendAsync shu belgi o'rnatilguncha kutadi (hub sekin qabul qilmoqda).
    public TaskCompletionSource? SendGate { get; set; }
    public bool Disposed { get; private set; }
    // Berilsa DisposeAsync shu belgi o'rnatilguncha tugamaydi (sekin yopilayotgan soket).
    public TaskCompletionSource? DisposeGate { get; set; }
    public List<byte[]> Sent { get { lock (_sent) return [.. _sent]; } }
    public Task<int?> Closed => _closed.Task;

    public Task ConnectAsync(CancellationToken ct) => FailConnect ? Task.FromException(new IOException("ulanib bo'lmadi")) : Task.CompletedTask;

    public async Task SendAsync(ReadOnlyMemory<byte> frame, CancellationToken ct)
    {
        if (SendGate is { } gate) await gate.Task.WaitAsync(ct);
        lock (_sent) _sent.Add(frame.ToArray());
    }

    public void Close(int? code) => _closed.TrySetResult(code);

    public async ValueTask DisposeAsync()
    {
        if (DisposeGate is { } gate) await gate.Task;
        Disposed = true;
    }
}

internal sealed class ThumbRig : IFrameSource
{
    private readonly Lock _gate = new();
    private readonly List<FakeThumbSocket> _sockets = [];
    private readonly List<long> _connectAt = [];
    private readonly List<int> _widths = [];
    private readonly List<long> _captureAt = [];

    public static readonly ThumbnailOptions Fast = new()
    {
        MinInterval = TimeSpan.FromMilliseconds(40),
        BackoffMin = TimeSpan.FromMilliseconds(40),
        BackoffMax = TimeSpan.FromMilliseconds(1600),
        ConnectTimeout = TimeSpan.FromSeconds(2),
        SendTimeout = TimeSpan.FromMilliseconds(500),
        Rng = new FixedRandom(0.999),
        MinReconnect = TimeSpan.FromMilliseconds(5),
    };

    public static readonly ThumbnailDirective Directive = new(50, 480);

    public Func<FakeThumbSocket> Make { get; set; } = () => new FakeThumbSocket();
    public Func<byte[]?> Frame { get; set; } = () => Jpeg("x");
    public Func<Task>? CaptureHook { get; set; }
    public ThumbnailUploader Uploader { get; }

    public ThumbRig(ThumbnailOptions? options = null) => Uploader = new ThumbnailUploader(Factory, this, options ?? Fast);

    public List<FakeThumbSocket> Sockets { get { lock (_gate) return [.. _sockets]; } }
    public List<long> ConnectAt { get { lock (_gate) return [.. _connectAt]; } }
    public List<int> Widths { get { lock (_gate) return [.. _widths]; } }
    public List<long> CaptureAt { get { lock (_gate) return [.. _captureAt]; } }
    public int Connects => Sockets.Count;
    public List<byte[]> Sent(int index) => Sockets.ElementAtOrDefault(index)?.Sent ?? [];

    private IThumbnailSocket Factory()
    {
        var socket = Make();
        lock (_gate)
        {
            _sockets.Add(socket);
            _connectAt.Add(Stopwatch.GetTimestamp());
        }
        return socket;
    }

    public async Task<byte[]?> CaptureAsync(int maxWidth, CancellationToken ct)
    {
        lock (_gate)
        {
            _widths.Add(maxWidth);
            _captureAt.Add(Stopwatch.GetTimestamp());
        }
        if (CaptureHook is { } hook) await hook();
        return Frame();
    }

    public static byte[] Jpeg(string label) => [0xFF, 0xD8, 0xFF, 0xE0, .. Encoding.ASCII.GetBytes($"frame-{label}")];

    public static double Ms(long from, long to) => Stopwatch.GetElapsedTime(from, to).TotalMilliseconds;
}

internal static class ThumbnailChecks
{
    public static async Task RunAsync()
    {
        Limits();
        await Streaming();
        await Frames();
        await Closing();
        await Reconnect();
        await Persistence();
        await Wire();
        await WireRetry();
        await Carries();
    }

    // Task 6 ko'rib chiqishidan: qabul qilib-uzib yuboradigan hub, 4409 dan keyingi Start poygasi, xato sababi logi.
    private static async Task Carries()
    {
        Check.Eq(new ThumbnailOptions().MinReconnect, TimeSpan.FromMilliseconds(250), "qayta ulanish pastki chegarasi standart 250 ms");

        // Qabul qilib darhol uzadigan hub: to'liq jitter 0 ga yaqin bo'lsa ham ulanishlar orasida pol bor.
        var rig = new ThumbRig(ThumbRig.Fast with { Rng = new FixedRandom(0), MinReconnect = TimeSpan.FromMilliseconds(80), BackoffMin = TimeSpan.FromMilliseconds(10) })
        {
            Make = () =>
            {
                var socket = new FakeThumbSocket();
                _ = Task.Run(async () =>
                {
                    await Task.Delay(1);
                    socket.Close(null);
                });
                return socket;
            },
        };
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Connects >= 5, "qabul qilib-uzadigan hub: qayta ulanishlar davom etadi");
        rig.Uploader.Stop();
        var gaps = rig.ConnectAt.Zip(rig.ConnectAt.Skip(1), ThumbRig.Ms).ToList();
        Check.True(gaps.All(g => g >= 70), $"jitter 0 bo'lsa ham ulanishlar orasida kamida ~80 ms ({string.Join(',', gaps.Select(g => (int)g))})");

        // Hub 4409 bilan yopdi, soket sekin yopilmoqda: shu paytda kelgan Start yangi oqimni ochadi (Done soketni yopishdan oldin qo'yiladi).
        var slow = new TaskCompletionSource();
        var races = new ThumbRig { Make = () => new FakeThumbSocket { DisposeGate = slow } };
        races.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => races.Sockets.Count == 1 && races.Sent(0).Count >= 1, "poyga: oqim ochiq");
        races.Sockets[0].Close(ThumbnailLimits.CloseLeftScope);
        await Checks.Eventually(() => !races.Uploader.Streaming, "poyga: hub yopdi, soket hali yopilmagan");
        races.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => races.Connects == 2, "4409 dan keyingi Start sekin yopilayotgan soketni kutmasdan yangi oqim ochadi");
        slow.SetResult();
        races.Uploader.Stop();

        // Ulanish xatosi sababi (payloadsiz qisqa kod) logga boradi, takrori emas.
        var log = new List<string>();
        var failing = new ThumbRig(ThumbRig.Fast with { Log = log.Add }) { Make = () => new FakeThumbSocket { FailConnect = true } };
        failing.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => failing.Connects >= 4, "ulanib bo'lmaydi: qayta urinishlar");
        failing.Uploader.Stop();
        Check.True(log.Count == 1 && log[0].StartsWith("thumbnails: ", StringComparison.Ordinal) && log[0].Contains("IOException", StringComparison.Ordinal) && !log[0].Contains("ulanib", StringComparison.Ordinal), $"sabab bir marta, istisno turi bilan, matnsiz: {string.Join('|', log)}");
    }

    // Raqamlar `packages/domain/src/thumbnails.ts` dan: hub qoidasi o'zgarsa bu sinov yiqiladi.
    private static void Limits()
    {
        var ts = File.ReadAllText(Check.RepoFile("packages/domain/src/thumbnails.ts"));
        int Value(string name) => int.Parse(Regex.Match(ts, $@"{name} = ([\d_]+)").Groups[1].Value.Replace("_", ""));
        Check.Eq(ThumbnailLimits.MinIntervalMs, Value("THUMBNAIL_CLIENT_MIN_INTERVAL_MS"), "kadr oralig'i pastki chegarasi domain bilan bir xil (500 ms)");
        Check.Eq(ThumbnailLimits.MaxBytes, Value("THUMBNAIL_MAX_BYTES"), "kadr hajmi chegarasi domain bilan bir xil (262144)");
        Check.Eq(ThumbnailLimits.MaxWidth, Value("THUMBNAIL_MAX_WIDTH"), "kenglik chegarasi domain bilan bir xil (480)");
        var o = new ThumbnailOptions();
        Check.True(o.MinInterval == TimeSpan.FromMilliseconds(500) && o.BackoffMin == TimeSpan.FromSeconds(1) && o.BackoffMax == TimeSpan.FromSeconds(30) &&
                   o.ConnectTimeout == TimeSpan.FromSeconds(10), "standart sozlamalar: 500 ms, backoff 1-30 s, handshake 10 s");
    }

    private static async Task Streaming()
    {
        // Ulanish ochilgach birinchi kadr darhol, kenglik yo'riqnomadan.
        var rig = new ThumbRig();
        rig.Uploader.Start(new ThumbnailDirective(50, 320));
        await Checks.Eventually(() => rig.Sockets.Count == 1 && rig.Sent(0).Count >= 1, "ulanish ochilgach kadr yuboriladi");
        Check.True(rig.Sent(0)[0].SequenceEqual(ThumbRig.Jpeg("x")) && rig.Widths[0] == 320, "kadr aynan manbadan, kenglik yo'riqnomadan (320)");
        await Checks.Eventually(() => rig.Uploader.Streaming, "oqim ochiq");
        rig.Uploader.Stop();

        // Bo'sh, katta va JPEG bo'lmagan kadr yuborilmaydi; aynan chegaradagi yuboriladi.
        rig = new ThumbRig();
        rig.Frame = () => null;
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Widths.Count >= 3, "kadr yo'q: capture urinishlari davom etadi");
        Check.Eq(rig.Sent(0).Count, 0, "null kadr yuborilmaydi");
        rig.Frame = () => ThumbRig.Jpeg("ok");
        await Checks.Eventually(() => rig.Sent(0).Count >= 1, "kadr paydo bo'lgach yuboriladi");
        byte[] Sized(int n) => [0xFF, 0xD8, 0xFF, .. new byte[n - 3]];
        rig.Frame = () => Sized(ThumbnailLimits.MaxBytes + 1);
        var before = rig.Sent(0).Count;
        var captures = rig.Widths.Count;
        await Checks.Eventually(() => rig.Widths.Count >= captures + 3, "katta kadr: capture davom etadi");
        Check.Eq(rig.Sent(0).Count, before, "262144+1 baytli kadr tashlanadi");
        rig.Frame = () => Sized(ThumbnailLimits.MaxBytes);
        await Checks.Eventually(() => rig.Sent(0).Any(f => f.Length == ThumbnailLimits.MaxBytes), "aynan 262144 baytli kadr yuboriladi");
        rig.Frame = () => [1, 2, 3, 4];
        before = rig.Sent(0).Count;
        captures = rig.Widths.Count;
        await Checks.Eventually(() => rig.Widths.Count >= captures + 3, "JPEG bo'lmagan kadr: capture davom etadi");
        Check.Eq(rig.Sent(0).Count, before, "JPEG bo'lmagan kadr tashlanadi");
        rig.Uploader.Stop();

        // Capture xatosi bitta kadrni tushiradi, sikl davom etadi.
        rig = new ThumbRig();
        var calls = 0;
        rig.Frame = () => ++calls == 1 ? throw new InvalidOperationException("capture yiqildi") : ThumbRig.Jpeg(calls.ToString());
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Sent(0).Count >= 1, "capture xatosidan keyin kadr yuboriladi");
        Check.True(!rig.Sent(0)[0].SequenceEqual(ThumbRig.Jpeg("1")), "xato bergan kadr yuborilmadi");
        rig.Uploader.Stop();

        // Oldingi kadr yozilayotganda yangi capture olinmaydi (navbat yo'q, xotira o'smaydi).
        rig = new ThumbRig { Make = () => new FakeThumbSocket { SendGate = new TaskCompletionSource() } };
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Widths.Count == 1, "birinchi capture");
        await Task.Delay(250);
        Check.Eq(rig.Widths.Count, 1, "yozish tugamaguncha yangi capture yo'q");
        rig.Sockets[0].SendGate!.SetResult();
        await Checks.Eventually(() => rig.Widths.Count >= 3, "yozish tugagach capture davom etadi");
        rig.Uploader.Stop();

        // Hub qabul qilmaydigan (osilgan) yozish SendTimeout dan keyin tashlanadi: ulanish qayta quriladi.
        rig = new ThumbRig { Make = () => new FakeThumbSocket { SendGate = new TaskCompletionSource() } };
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Connects >= 2 && rig.Sockets[0].Disposed, "osilgan yozish ulanishni qayta quradi (SendTimeout 500 ms)");
        rig.Uploader.Stop();

        // Oraliq pastki chegaradan kamaymaydi.
        rig = new ThumbRig(ThumbRig.Fast with { MinInterval = TimeSpan.FromMilliseconds(150) });
        rig.Uploader.Start(new ThumbnailDirective(10, 480));
        await Checks.Eventually(() => rig.CaptureAt.Count >= 4, "oraliq chegarasi: 4 ta capture");
        var gaps = rig.CaptureAt.Zip(rig.CaptureAt.Skip(1), ThumbRig.Ms).ToList();
        Check.True(gaps.All(g => g >= 135), $"10 ms so'ralgan oraliq 150 ms ga ko'tariladi ({string.Join(',', gaps.Select(g => (int)g))})");
        rig.Uploader.Stop();

        // Takror Start bir xil oqim; o'zgargan yo'riqnoma ochiq oqimda keyingi capture dan kuchga kiradi.
        rig = new ThumbRig();
        rig.Uploader.Start(ThumbRig.Directive);
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Widths.Count >= 2, "takror start: capture ishlayapti");
        rig.Uploader.Start(new ThumbnailDirective(50, 320));
        await Checks.Eventually(() => rig.Widths.Contains(320), "o'zgargan yo'riqnoma (kenglik 320) ochiq oqimda qo'llandi");
        Check.Eq(rig.Connects, 1, "takror va o'zgargan start yangi ulanish ochmaydi");
        rig.Uploader.Stop();
    }

    private static async Task Frames()
    {
        // Stop: soket yopiladi, capture va qayta ulanish tugaydi, ikkinchi Stop xavfsiz.
        var rig = new ThumbRig();
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Uploader.Streaming, "stop sinovi: oqim ochiq");
        rig.Uploader.Stop();
        Check.True(!rig.Uploader.Streaming, "Stop darhol oqimni yopiq deb ko'rsatadi");
        await Checks.Eventually(() => rig.Sockets[0].Disposed, "Stop soketni yopadi");
        var captures = rig.Widths.Count;
        await Task.Delay(300);
        Check.True(rig.Widths.Count <= captures + 1 && rig.Connects == 1, "Stop dan keyin capture ham, qayta ulanish ham yo'q");
        rig.Uploader.Stop();

        // Stop paytida olinayotgan kadr yuborilmaydi.
        var release = new TaskCompletionSource();
        rig = new ThumbRig { CaptureHook = () => release.Task };
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Widths.Count == 1, "kech kadr: capture boshlandi");
        rig.Uploader.Stop();
        release.SetResult();
        await Task.Delay(200);
        Check.Eq(rig.Sent(0).Count, 0, "Stop dan keyin tugagan capture kadri yuborilmaydi");
    }

    private static async Task Closing()
    {
        foreach (var code in new[] { ThumbnailLimits.CloseLeftScope, ThumbnailLimits.CloseReplaced })
        {
            var rig = new ThumbRig();
            rig.Uploader.Start(ThumbRig.Directive);
            await Checks.Eventually(() => rig.Uploader.Streaming && rig.Sent(0).Count >= 1, $"{code}: oqim ochiq");
            rig.Sockets[0].Close(code);
            await Checks.Eventually(() => !rig.Uploader.Streaming && rig.Sockets[0].Disposed, $"{code}: oqim yopildi");
            await Task.Delay(400);
            Check.Eq(rig.Connects, 1, $"{code} dan keyin keyingi Start gacha qayta ulanilmaydi (backoff 40 ms, 400 ms kutildi)");
            var captures = rig.Widths.Count;
            await Task.Delay(150);
            Check.True(rig.Widths.Count <= captures + 1, $"{code} dan keyin capture to'xtagan");
            rig.Uploader.Start(ThumbRig.Directive);
            await Checks.Eventually(() => rig.Connects == 2 && rig.Sent(1).Count >= 1, $"{code}: keyingi Start (heartbeat) qayta ulaydi va kadr yuboradi");
            rig.Uploader.Stop();
        }

        // Dars almashsa agent avval Stop, keyin Start chaqiradi: eski soket yopiladi, yangisi ochiladi.
        var swap = new ThumbRig();
        swap.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => swap.Uploader.Streaming, "dars almashish: oqim ochiq");
        swap.Uploader.Stop();
        swap.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => swap.Connects == 2 && swap.Sockets[0].Disposed && swap.Sent(1).Count >= 1, "Stop, so'ng Start: eski soket yopildi, yangisida kadr");
        swap.Uploader.Stop();
    }

    private static async Task Reconnect()
    {
        // Hub uzsa backoff bilan qayta ulanadi (to'liq jitter: Rng 0,999 -> cap): 40, 80, 160, 320, 640 ms. Ochilgach backoff boshiga qaytadi.
        var rig = new ThumbRig();
        var failing = 5;
        rig.Make = () => new FakeThumbSocket { FailConnect = Interlocked.Decrement(ref failing) >= 0 };
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => rig.Connects >= 6 && rig.Sent(5).Count >= 1, "ochilmagan ulanishlar qayta uriladi, oltinchisi kadr yuboradi");
        var at = rig.ConnectAt;
        var gaps = at.Zip(at.Skip(1), ThumbRig.Ms).Take(5).ToList();
        var expected = new[] { 40, 80, 160, 320, 640 };
        Check.True(gaps.Zip(expected).All(p => p.First >= p.Second * 0.9), $"backoff 40, 80, 160, 320, 640 ms dan kam emas ({string.Join(',', gaps.Select(g => (int)g))})");
        rig.Sockets[5].Close(1006);
        await Checks.Eventually(() => rig.Connects >= 7, "uzilgan oqim qayta ulanadi");
        Check.True(ThumbRig.Ms(rig.ConnectAt[5], rig.ConnectAt[6]) < 400, "muvaffaqiyatli ochilgach backoff boshiga qaytdi (640 ms emas)");
        rig.Uploader.Stop();

        // Backoff chegarasi: 20 -> 80 ms dan oshmaydi.
        var capped = new ThumbRig(ThumbRig.Fast with { BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(80) });
        capped.Make = () => new FakeThumbSocket { FailConnect = true };
        capped.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => capped.Connects >= 8, "backoff chegarasi: 8 urinish");
        var cappedGaps = capped.ConnectAt.Zip(capped.ConnectAt.Skip(1), ThumbRig.Ms).ToList();
        Check.True(cappedGaps.Skip(4).All(g => g >= 72 && g < 400), $"backoff 80 ms da to'xtaydi ({string.Join(',', cappedGaps.Select(g => (int)g))})");
        capped.Uploader.Stop();
        var attempts = capped.Connects;
        await Task.Delay(300);
        Check.True(capped.Connects <= attempts + 1, "Stop qayta ulanish taymerini o'ldiradi");

        // Ulanish istisno bilan yiqilsa ham (soket yaratilmaydi) qayta uriniladi.
        var throwing = new ThumbRig();
        var made = 0;
        var attemptsAt = new List<long>();
        var uploader = new ThumbnailUploader(() =>
        {
            lock (attemptsAt) attemptsAt.Add(Stopwatch.GetTimestamp());
            made++;
            throw new InvalidOperationException("imzo yiqildi");
        }, throwing, ThumbRig.Fast);
        uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => made >= 3, "soket yaratilmasa ham backoff bilan qayta uriniladi");
        uploader.Stop();
        await Task.Delay(300);
        var total = made;
        await Task.Delay(300);
        Check.Eq(made, total, "Stop dan keyin urinish yo'q");
    }

    // Kadr baytlari agentning holat fayllariga (overlay.json, outcomes.json) va UI ga boradigan holatga tushmaydi.
    private static async Task Persistence()
    {
        var marker = Encoding.ASCII.GetBytes("NSMARK-persist");
        var thumbs = new ThumbRig { Frame = () => ThumbRig.Jpeg("NSMARK-persist") };
        await using var rig = AgentRig.Create(thumbnails: thumbs.Uploader);
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "7"));
        rig.Agent.Start();
        await Checks.Eventually(() => thumbs.Sent(0).Count >= 3, "kadrlar agent orqali soketga oqdi");
        await rig.Agent.StopAsync();
        var files = Directory.GetFiles(rig.Dir, "*", SearchOption.AllDirectories);
        Check.True(files.Length > 0 && files.All(f => File.ReadAllBytes(f).AsSpan().IndexOf(marker) < 0), $"kadr baytlari holat fayllariga yozilmaydi ({files.Length} fayl)");
        Check.True(rig.Ui.Statuses.All(st => !st.ToString().Contains("NSMARK", StringComparison.Ordinal)), "kadr baytlari UI holatiga tushmaydi");
    }

    // Handshake 401 olsa (parallel so'rov imzosi hubga oldin yetdi) backoff (5 s) kutilmaydi: yangi imzo bilan darhol qayta uriniladi.
    // `Poke` backoff kutayotgan oqimni uyg'otadi.
    private static async Task WireRetry()
    {
        var ca = TestCa.Create("Thumbnail CA");
        await using var hub = new WsHub(ca.Issue("localhost")) { Reject401 = 1 };
        var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var slow = ThumbRig.Fast with { BackoffMin = TimeSpan.FromSeconds(5), BackoffMax = TimeSpan.FromSeconds(5), MinReconnect = TimeSpan.FromSeconds(5) };
        var rig = new ThumbRigWire(client, slow);
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => hub.Upgrades == 1 && hub.Frames.Count >= 1, "handshake 401: backoff kutilmay darhol qayta ulandi", 3_000);
        var stamps = hub.Handshakes.Select(h => long.Parse(h["x-ns-timestamp"])).ToList();
        Check.True(stamps.Count == 2 && stamps[1] > stamps[0], $"qayta urinish yangi imzo bilan (timestamp o'sdi: {string.Join(",", stamps)})");
        hub.Drop();
        await Checks.Eventually(() => !rig.Uploader.Streaming, "uzilish: oqim yopiq");
        await Task.Delay(300);
        Check.Eq(hub.Upgrades, 1, "MinReconnect (5 s) kutilmoqda");
        rig.Uploader.Poke();
        await Checks.Eventually(() => hub.Upgrades == 2, "Poke backoff kutayotgan oqimni darhol qayta ulaydi", 2_000);
        rig.Uploader.Stop();

        // Ikki marta 401: faqat bitta darhol qayta urinish, keyin backoff (tight loop yo'q).
        await using var refusing = new WsHub(ca.Issue("localhost")) { Reject401 = 2 };
        using var second = new HubClient(refusing.Origin, ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var refused = new ThumbRigWire(second, slow);
        refused.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => refusing.Handshakes.Count == 2, "ikki marta 401: bitta qayta urinish", 3_000);
        await Task.Delay(700);
        Check.True(refusing.Handshakes.Count == 2 && refusing.Upgrades == 0, $"ikkinchi 401 dan keyin backoff kutiladi ({refusing.Handshakes.Count} handshake)");
        refused.Uploader.Stop();
        client.Dispose();
    }

    // Haqiqiy ClientWebSocket: imzolangan handshake, biriktirilgan CA, yopish kodlari. Hub o'rnida `WsHub`.
    private static async Task Wire()
    {
        var ca = TestCa.Create("Thumbnail CA");
        await using var hub = new WsHub(ca.Issue("localhost"));
        var key = DeviceKey.Generate().Key;
        var deviceId = Guid.NewGuid();
        var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(key, deviceId, null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var rig = new ThumbRigWire(client);
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => hub.Frames.Count >= 2, "haqiqiy WSS: kadrlar hubga yetdi");
        var head = hub.Handshakes.First();
        Check.True(head["path"] == ThumbnailLimits.Path && head["method"] == "GET", "handshake GET /api/v1/device/thumbnails");
        Check.True(head["x-ns-device-id"] == deviceId.ToString() && long.TryParse(head["x-ns-timestamp"], out _) && head["x-ns-signature"].Length > 40 &&
                   !head.ContainsKey("x-ns-signer"), "handshake imzolangan (qurilma, vaqt, imzo), Companion sifatida (x-ns-signer yo'q)");
        Check.True(hub.Frames.All(f => f.SequenceEqual(ThumbRig.Jpeg("wire"))), "hub kadrni bayt-bayt oldi");

        // 4409: hub oqimni yopadi, uploader keyingi Start gacha jim.
        await hub.CloseAsync(ThumbnailLimits.CloseLeftScope);
        await Checks.Eventually(() => !rig.Uploader.Streaming, "hub 4409 yopdi: oqim yopiq");
        var upgrades = hub.Upgrades;
        await Task.Delay(500);
        Check.Eq(hub.Upgrades, upgrades, "4409 dan keyin qayta ulanish bo'lmadi (haqiqiy yopish kodi o'qildi)");
        rig.Uploader.Start(ThumbRig.Directive);
        await Checks.Eventually(() => hub.Upgrades == upgrades + 1, "keyingi Start qayta ulaydi");

        // TCP uzilishi (kodsiz): backoff bilan qayta ulanadi.
        await Checks.Eventually(() => rig.Uploader.Streaming, "uzilishdan oldin oqim ochiq");
        hub.Drop();
        await Checks.Eventually(() => hub.Upgrades == upgrades + 2, "kodsiz uzilishdan keyin qayta ulandi");
        rig.Uploader.Stop();
        client.Dispose();

        // TLS fail-closed: boshqa CA ga ishonilsa ham, nom mos kelmasa ham handshake'ga yetmaydi.
        var rogue = TestCa.Create("Rogue CA");
        foreach (var (name, pem, origin) in new[] { ("noma'lum CA", rogue.Pem, hub.Origin), ("nom mos emas", ca.Pem, new Uri($"https://127.0.0.1:{hub.Origin.Port}")) })
        {
            var before = hub.Upgrades;
            var bad = new HubClient(origin, pem, new RequestSigner(key, deviceId, null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            var attempt = new ThumbRigWire(bad, ThumbRig.Fast with { BackoffMin = TimeSpan.FromMilliseconds(30) });
            attempt.Uploader.Start(ThumbRig.Directive);
            await Task.Delay(700);
            Check.True(hub.Upgrades == before && !attempt.Uploader.Streaming, $"TLS {name}: handshake ham, kadr ham yo'q (fail-closed)");
            attempt.Uploader.Stop();
            bad.Dispose();
        }
    }

    // Uploader + haqiqiy soket + doimiy kadr.
    private sealed class ThumbRigWire : IFrameSource
    {
        public ThumbnailUploader Uploader { get; }

        public ThumbRigWire(HubClient client, ThumbnailOptions? options = null) =>
            Uploader = new ThumbnailUploader(ThumbnailSockets.ForHub(client), this, options ?? ThumbRig.Fast);

        public Task<byte[]?> CaptureAsync(int maxWidth, CancellationToken ct) => Task.FromResult<byte[]?>(ThumbRig.Jpeg("wire"));
    }
}

// Jarayon ichidagi WSS server: HTTP upgrade qo'lda, so'ng `WebSocket.CreateFromStream` (server rejimi).
internal sealed class WsHub : IAsyncDisposable
{
    private const string Guid13 = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 _cert;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _loop;
    private readonly List<Task> _connections = [];
    private volatile WebSocket? _current;
    private volatile TcpClient? _tcp;
    private int _upgrades;
    private int _reject401;
    // Birinchi shuncha handshake 401 bilan rad etiladi (imzo tartibi buzilgan hub).
    public int Reject401 { init => _reject401 = value; }

    public Uri Origin { get; }
    public int Upgrades => Volatile.Read(ref _upgrades);
    public ConcurrentQueue<Dictionary<string, string>> Handshakes { get; } = new();
    public ConcurrentQueue<byte[]> Frames { get; } = new();

    public WsHub(X509Certificate2 cert)
    {
        _cert = cert;
        _listener.Start();
        Origin = new Uri($"https://localhost:{((IPEndPoint)_listener.LocalEndpoint).Port}");
        _loop = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    var tcp = await _listener.AcceptTcpClientAsync(_stop.Token);
                    lock (_connections) _connections.Add(Task.Run(() => ServeAsync(tcp)));
                }
            }
            catch (OperationCanceledException) { }
        });
    }

    private async Task ServeAsync(TcpClient tcp)
    {
        using var _ = tcp;
        try
        {
            await using var tls = new SslStream(tcp.GetStream());
            await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = _cert }, _stop.Token);
            var head = new List<byte>();
            var one = new byte[1];
            while (!(head.Count >= 4 && head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n'))
            {
                if (await tls.ReadAsync(one, _stop.Token) == 0) return;
                head.Add(one[0]);
            }
            var lines = Encoding.ASCII.GetString(head.ToArray()).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            var request = lines[0].Split(' ');
            var headers = lines.Skip(1).Select(l => l.Split(':', 2)).ToDictionary(p => p[0].Trim().ToLowerInvariant(), p => p[1].Trim());
            headers["method"] = request[0];
            headers["path"] = request[1];
            Handshakes.Enqueue(headers);
            if (Interlocked.Decrement(ref _reject401) >= 0)
            {
                await tls.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"), _stop.Token);
                await tls.FlushAsync(_stop.Token);
                return;
            }
            var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(headers["sec-websocket-key"] + Guid13)));
            await tls.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n\r\n"), _stop.Token);
            await tls.FlushAsync(_stop.Token);
            using var ws = WebSocket.CreateFromStream(tls, new WebSocketCreationOptions { IsServer = true, KeepAliveInterval = TimeSpan.Zero });
            _current = ws;
            _tcp = tcp;
            Interlocked.Increment(ref _upgrades);
            var buffer = new byte[ThumbnailLimits.MaxBytes + 1024];
            var length = 0;
            while (true)
            {
                var r = await ws.ReceiveAsync(buffer.AsMemory(length), _stop.Token);
                if (r.MessageType == WebSocketMessageType.Close)
                {
                    try { await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, _stop.Token); }
                    catch (Exception) { }
                    return;
                }
                length += r.Count;
                if (!r.EndOfMessage) continue;
                Frames.Enqueue(buffer[..length]);
                length = 0;
            }
        }
        catch (Exception e) when (e is IOException or System.Security.Authentication.AuthenticationException or OperationCanceledException or ObjectDisposedException
                                      or SocketException or WebSocketException or InvalidOperationException) { }
    }

    // Hub yopish kodi bilan yopadi (4409 va h.k.).
    public async Task CloseAsync(int code)
    {
        if (_current is { } ws) await ws.CloseOutputAsync((WebSocketCloseStatus)code, "scope_changed", _stop.Token);
    }

    // Yopish kadrisiz, TCP darajasida uzadi.
    public void Drop() => _tcp?.Client.Close(0);

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        _listener.Stop();
        await _loop;
        Task[] all;
        lock (_connections) all = [.. _connections];
        await Task.WhenAll(all);
        _cert.Dispose();
    }
}
