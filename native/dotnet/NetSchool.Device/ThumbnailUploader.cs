using System.Diagnostics;
using System.Net.WebSockets;
using System.Security.Cryptography.X509Certificates;

namespace NetSchool.Device;

// Hub miniatura qoidalari (`packages/domain/src/thumbnails.ts`, Companion `thumbnails.ts`).
public static class ThumbnailLimits
{
    public const string Path = "/api/v1/device/thumbnails";
    // THUMBNAIL_CLIENT_MIN_INTERVAL_MS: hub bundan tez kelgan kadrni tashlaydi.
    public const int MinIntervalMs = 500;
    // THUMBNAIL_MAX_BYTES.
    public const int MaxBytes = 262_144;
    // THUMBNAIL_MAX_WIDTH.
    public const int MaxWidth = 480;
    // Hub yopish kodlari: 4409 - qurilma darsda ham kuzatuvda ham emas; 4000 - shu qurilmaning boshqa oqimi almashtirdi.
    public const int CloseLeftScope = 4409;
    public const int CloseReplaced = 4000;
}

// `{ intervalMs, maxWidth }`: heartbeat'dagi `lesson.thumbnails` yoki darssiz kuzatuv uchun yuqori daraja `thumbnails`.
public sealed record ThumbnailDirective(int IntervalMs, int MaxWidth);

// Ekran kadri manbai: JPEG yoki null (ruxsat yo'q, UI yo'q, bo'sh kadr). Kadr hech qayerga yozilmaydi.
public interface IFrameSource
{
    Task<byte[]?> CaptureAsync(int maxWidth, CancellationToken ct);
}

// Agent ko'radigan oqim: heartbeat yo'riqnomasi bo'lsa `Start` (takror chaqirish xavfsiz), bo'lmasa `Stop`.
public interface IThumbnailStream
{
    void Start(ThumbnailDirective directive);
    void Stop();
    // Tarmoq qaytdi: backoff kutayotgan oqim darhol qayta uriniladi.
    void Poke() { }
}

public interface IThumbnailSocket : IAsyncDisposable
{
    Task ConnectAsync(CancellationToken ct);
    Task SendAsync(ReadOnlyMemory<byte> frame, CancellationToken ct);
    // Hub yopdi (yopish kodi) yoki ulanish kodsiz uzildi (null). Xato bilan tugamaydi.
    Task<int?> Closed { get; }
}

// Har urinishda yangi, yangidan imzolangan soket.
public delegate IThumbnailSocket ThumbnailSocketFactory();

public sealed record ThumbnailOptions
{
    public TimeSpan MinInterval { get; init; } = TimeSpan.FromMilliseconds(ThumbnailLimits.MinIntervalMs);
    public TimeSpan BackoffMin { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffMax { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan ConnectTimeout { get; init; } = TimeSpan.FromSeconds(10);
    // Hub qabul qilmagan kadr oqimni osib qo'ymasin: shuncha vaqtda yozilmasa ulanish qayta quriladi.
    public TimeSpan SendTimeout { get; init; } = TimeSpan.FromSeconds(10);
    // Qabul qilib darhol uzadigan hubga to'liq jitter 0 ga yaqin kechikish berib, qizib ketgan sikl bo'lmasin: ulanishlar orasidagi pol.
    public TimeSpan MinReconnect { get; init; } = TimeSpan.FromMilliseconds(250);
    // Ulanish/yozish xatosining qisqa sababi (payloadsiz): faqat o'zgarganda chaqiriladi. Xizmat jurnaliga yoziladi.
    public Action<string>? Log { get; init; }
    public Random Rng { get; init; } = Random.Shared;
}

// Dars davomida (yoki admin kuzatganda) miniaturani hub'ga yuboradi (Companion `thumbnails.ts`). Faqat oxirgi kadr kerak, shuning
// uchun oldingisi yozilib bo'lmaguncha yangisi olinmaydi (navbat yo'q, xotira o'smaydi). Kadr faqat xotirada: diskka ham logga ham yozilmaydi.
// `Start` har heartbeat'da chaqirilishi mumkin: ishlab turgan oqimda yangi yo'riqnomani saqlaydi, xolos. Hub 4409/4000 bilan yopsa,
// keyingi `Start` gacha jim turadi (aks holda ikki nusxa kurashadi).
public sealed class ThumbnailUploader(ThumbnailSocketFactory connect, IFrameSource source, ThumbnailOptions? options = null) : IThumbnailStream, IDisposable
{
    private readonly ThumbnailOptions _opts = options ?? new ThumbnailOptions();
    private readonly Lock _gate = new();
    private volatile ThumbnailDirective? _directive;
    private Run? _run;
    private TaskCompletionSource _poke = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void Poke() => Interlocked.Exchange(ref _poke, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();

    private sealed class Run
    {
        public CancellationTokenSource Stop { get; } = new();
        public volatile bool Open;
        // Sikl tugadi (to'xtatildi yoki hub yopdi): keyingi `Start` yangisini ochadi.
        public volatile bool Done;
    }

    public bool Streaming
    {
        get { lock (_gate) return _run is { Open: true, Done: false }; }
    }

    public void Start(ThumbnailDirective directive)
    {
        // shortcut: yo'riqnoma o'zgarsa u keyingi capture'dan boshlab qo'llanadi (joriy kutish eski oraliqda tugaydi); server oraliqni o'zgartirmaydi.
        var next = directive with { IntervalMs = Math.Max(directive.IntervalMs, (int)_opts.MinInterval.TotalMilliseconds) };
        lock (_gate)
        {
            _directive = next;
            if (_run is { Done: false }) return;
            var run = _run = new Run();
            _ = Task.Run(() => RunAsync(run));
        }
    }

    public void Stop()
    {
        Run? run;
        lock (_gate)
        {
            _directive = null;
            run = _run;
            _run = null;
        }
        run?.Stop.Cancel();
    }

    public void Dispose() => Stop();

    private async Task RunAsync(Run run)
    {
        var ct = run.Stop.Token;
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        try
        {
            while (!ct.IsCancellationRequested)
            {
                int? code = null;
                IThumbnailSocket? socket = null;
                try
                {
                    socket = connect();
                    using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        handshake.CancelAfter(_opts.ConnectTimeout);
                        await socket.ConnectAsync(handshake.Token);
                    }
                    run.Open = true;
                    backoff.Reset();
                    code = await StreamAsync(socket, ct);
                }
                catch (Exception e)
                {
                    // Ulanib bo'lmadi, kadr yozib bo'lmadi yoki to'xtatildi: to'xtatilgan bo'lsa quyida chiqiladi, aks holda backoff bilan qayta uriniladi.
                    if (!ct.IsCancellationRequested) Note(e is HubException h ? $"{h.Kind} {h.Status}" : e.GetType().Name);
                }
                // Chiqish qarori soketni yopishdan oldin: sekin yopilayotgan soket paytida kelgan Start yangi oqimni ochishi kerak.
                var exit = ct.IsCancellationRequested || code is ThumbnailLimits.CloseLeftScope or ThumbnailLimits.CloseReplaced;
                run.Open = false;
                if (exit)
                    lock (_gate) run.Done = true;
                if (socket != null)
                    try { await socket.DisposeAsync(); }
                    catch (Exception) { }
                if (exit) return;
                // To'liq jitter 0 ga yaqin bo'lishi mumkin: pol qabul qilib-uzadigan hubga tez-tez urilishdan saqlaydi.
                var poked = Volatile.Read(ref _poke).Task;
                try
                {
                    using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    var sleep = Task.Delay(TimeSpan.FromTicks(Math.Max(backoff.Next().Ticks, _opts.MinReconnect.Ticks)), wait.Token);
                    if (await Task.WhenAny(sleep, poked) == poked) backoff.Reset();
                    await wait.CancelAsync();
                }
                catch (OperationCanceledException) { }
            }
        }
        finally
        {
            lock (_gate) run.Done = true;
        }
    }

    private string? _lastLog;

    private void Note(string reason)
    {
        var line = $"thumbnails: connection failed ({reason})";
        lock (_gate)
        {
            if (line == _lastLog) return;
            _lastLog = line;
        }
        try { _opts.Log?.Invoke(line); }
        catch (Exception) { }
    }

    // Ochiq soketda kadr yuboradi. Hub yopsa yopish kodi, yozib bo'lmasa null (ulanish qayta quriladi).
    private async Task<int?> StreamAsync(IThumbnailSocket socket, CancellationToken ct)
    {
        var closed = socket.Closed;
        while (true)
        {
            if (closed.IsCompleted) return await closed;
            if (_directive is not { } directive) return null;
            var tick = Stopwatch.GetTimestamp();
            byte[]? frame = null;
            try { frame = await source.CaptureAsync(directive.MaxWidth, ct); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception) { /* bitta kadr tushib qoladi; sikl davom etadi */ }
            // Capture davomida hub yopgan bo'lsa yoki to'xtatilgan bo'lsa kadr yuborilmaydi.
            ct.ThrowIfCancellationRequested();
            if (!closed.IsCompleted && frame is { Length: > 0 and <= ThumbnailLimits.MaxBytes } && IsJpeg(frame))
            {
                using var send = CancellationTokenSource.CreateLinkedTokenSource(ct);
                send.CancelAfter(_opts.SendTimeout);
                try { await socket.SendAsync(frame, send.Token); }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch (Exception) { return null; }
            }
            // Oraliq capture boshidan sanaladi: kadr sekin olinsa ham sur'at siljimaydi.
            var wait = TimeSpan.FromMilliseconds(directive.IntervalMs) - Stopwatch.GetElapsedTime(tick);
            if (wait <= TimeSpan.Zero) continue;
            using var sleep = CancellationTokenSource.CreateLinkedTokenSource(ct);
            await Task.WhenAny(Task.Delay(wait, sleep.Token), closed);
            await sleep.CancelAsync();
            ct.ThrowIfCancellationRequested();
        }
    }

    private static bool IsJpeg(byte[] frame) => frame is [0xFF, 0xD8, 0xFF, ..];
}

// Hubga `wss://.../api/v1/device/thumbnails`: handshake `HubClient` bilan bir xil imzo, TLS qoidalari va CA (proxy yo'q).
public static class ThumbnailSockets
{
    public static ThumbnailSocketFactory ForHub(HubClient hub) => () => new HubThumbnailSocket(hub);
}

internal sealed class HubThumbnailSocket : IThumbnailSocket
{
    private readonly HubClient _hub;
    private readonly Uri _uri;
    private ClientWebSocket? _ws;
    private readonly TaskCompletionSource<int?> _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public HubThumbnailSocket(HubClient hub)
    {
        _hub = hub;
        _uri = new Uri($"wss://{hub.Origin.Authority}{ThumbnailLimits.Path}");
    }

    public Task<int?> Closed => _closed.Task;

    // Imzo ulanish oldidan olinadi. Hub `ts` o'sishini talab qiladi: parallel so'rov (poll) imzosi keyin olinib oldin yetsa handshake 401 oladi
    // (HTTP so'rovlari kabi) shuning uchun yangi imzo bilan bir marta darhol qayta uriniladi, backoff (1-30 s) kutilmaydi.
    public async Task ConnectAsync(CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            var ws = _ws = Prepare();
            try
            {
                await ws.ConnectAsync(_uri, ct);
                break;
            }
            // Yiqilgan oxirgi soketni `DisposeAsync` yopadi.
            catch (Exception) when (attempt == 0 && ws.HttpStatusCode == System.Net.HttpStatusCode.Unauthorized && !ct.IsCancellationRequested)
            {
                ws.Dispose();
            }
        }
        _ = ReceiveAsync();
    }

    private ClientWebSocket Prepare()
    {
        var ws = new ClientWebSocket();
        foreach (var (name, value) in _hub.Sign(HttpMethod.Get, _uri.PathAndQuery, [])) ws.Options.SetRequestHeader(name, value);
        ws.Options.Proxy = null;
        ws.Options.CollectHttpResponseDetails = true;
        ws.Options.RemoteCertificateValidationCallback = (_, certificate, chain, errors) => _hub.ValidateServer(certificate as X509Certificate2, chain, errors);
        return ws;
    }

    // Hub kadr yubormaydi, lekin o'qish shart: faqat shu yopish kodini (4409/4000) va hub ping'iga pong'ni ushlaydi.
    private async Task ReceiveAsync()
    {
        int? code = null;
        try
        {
            var buffer = new byte[256];
            while (true)
            {
                var received = await _ws!.ReceiveAsync(buffer, CancellationToken.None);
                if (received.MessageType != WebSocketMessageType.Close) continue;
                code = received.CloseStatus is { } status ? (int)status : null;
                break;
            }
        }
        catch (Exception) { }
        _closed.TrySetResult(code);
    }

    public Task SendAsync(ReadOnlyMemory<byte> frame, CancellationToken ct) =>
        _ws!.SendAsync(frame, WebSocketMessageType.Binary, true, ct).AsTask();

    public async ValueTask DisposeAsync()
    {
        if (_ws == null) return;
        try
        {
            using var grace = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            if (_ws.State is WebSocketState.Open or WebSocketState.CloseReceived) await _ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, grace.Token);
        }
        catch (Exception) { }
        _ws.Dispose();
    }
}
