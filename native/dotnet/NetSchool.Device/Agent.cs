using System.Text.Json;
using System.Text.Json.Nodes;

namespace NetSchool.Device;

// Buyruqlar manbai. Hozir yagona amalga oshirish long-poll; WSS ga o'tilsa (ochiq savol 4) faqat shu chegara almashadi.
public interface ICommandSource
{
    Task<IReadOnlyList<JsonElement>> NextAsync(CancellationToken ct);
}

// `GET /device/commands?wait=N`: hub buyruq paydo bo'lguncha (eng ko'pi N soniya) javobni ushlab turadi. `Poll` yo'lagi:
// uzoq so'rov control (heartbeat, kvitansiya) navbatini to'smaydi.
public sealed class LongPollSource(HubClient hub, int waitSeconds) : ICommandSource
{
    public async Task<IReadOnlyList<JsonElement>> NextAsync(CancellationToken ct)
    {
        var reply = await hub.SendJsonAsync(HttpMethod.Get, $"/api/v1/device/commands?wait={waitSeconds}", null,
            DeviceJson.Default.CommandsResponse, new HubCall { Lane = HubLane.Poll, Timeout = TimeSpan.FromSeconds(waitSeconds + 10) }, ct);
        return reply?.Commands ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty command list body");
    }
}

public sealed record AgentOptions
{
    public TimeSpan Heartbeat { get; init; } = TimeSpan.FromSeconds(10);
    public int PollWaitSeconds { get; init; } = 25;
    public TimeSpan CapabilityCheck { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan OverlayTick { get; init; } = TimeSpan.FromSeconds(1);
    // Heartbeat tez qayta uriniladi (Task 10): u hub holatining yagona egasi, uzilish qisqa bo'lsa darhol tiklanishi kerak.
    public TimeSpan HeartbeatBackoffMin { get; init; } = TimeSpan.FromMilliseconds(250);
    public TimeSpan HeartbeatBackoffMax { get; init; } = TimeSpan.FromMilliseconds(1500);
    public TimeSpan BackoffMin { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffMax { get; init; } = TimeSpan.FromSeconds(30);
    // Rad etilgan qurilma shuncha oralig'ida heartbeat bilan tekshiriladi (qayta ro'yxatdan o'tgan bo'lishi mumkin).
    public TimeSpan RejectedProbe { get; init; } = TimeSpan.FromSeconds(60);
    public Random Rng { get; init; } = Random.Shared;
}

public sealed record AgentDeps(
    HubClient Hub,
    CommandProcessor Commands,
    OverlayLease Overlay,
    IStudentUi Ui,
    Func<CancellationToken, Task<PlatformFacts>> Facts)
{
    // Berilmasa long-poll (`AgentOptions.PollWaitSeconds`).
    public ICommandSource? Source { get; init; }
    // Berilmasa yumshoq overlay.
    public Func<Enforcement>? Enforcement { get; init; }
    public IClock? Clock { get; init; }
}

// Qurilma sikllari (Companion `agent.ts`): heartbeat (hub holatining yagona egasi), buyruq long-poll, capability yangilash
// va overlay ijarasi. Yozuv, miniatura, namoyish va siyosat sikllari keyingi vazifalarda qo'shiladi.
public sealed class Agent
{
    private static readonly TimeSpan PollGate = TimeSpan.FromMilliseconds(50);

    private readonly AgentDeps deps;
    private readonly AgentOptions _opts;
    private readonly IClock _clock;
    private readonly Lock _gate = new();
    private CancellationTokenSource? _stop;
    private Task[] _loops = [];
    private AgentStatus? _lastEmitted;
    private AgentStatus _status = new(HubState.Connecting, null, null, new OverlayView(false, null, null), 0, Enforcement.Soft, null, "off", "off");

    public Agent(AgentDeps deps, AgentOptions? options = null)
    {
        this.deps = deps;
        _opts = options is { PollWaitSeconds: < 1 } ? options with { PollWaitSeconds = 1 } : options ?? new AgentOptions();
        _clock = deps.Clock ?? new DeviceClock();
    }

    public Guid? LessonId
    {
        get { lock (_gate) return _status.LessonId; }
    }

    private HubState HubState
    {
        get { lock (_gate) return _status.Hub; }
    }

    public void Start()
    {
        if (_stop != null) return;
        var stop = _stop = new CancellationTokenSource();
        deps.Overlay.Restore();
        Emit(s => s);
        _loops = [Run(HeartbeatLoopAsync, stop.Token), Run(PollLoopAsync, stop.Token), Run(CapabilityLoopAsync, stop.Token), Run(OverlayLoopAsync, stop.Token)];
    }

    // Hamma hub so'rovlari (heartbeat, capability, long-poll, kvitansiya) bekor qilinadi: chiqish yoki o'chirish kutib qolmaydi.
    public async Task StopAsync()
    {
        var stop = _stop;
        if (stop == null) return;
        await stop.CancelAsync();
        await Task.WhenAll(_loops);
        await deps.Commands.DrainAsync();
        _loops = [];
        _stop = null;
        stop.Dispose();
    }

    public async Task RaiseHelpAsync()
    {
        var help = await deps.Hub.SendJsonAsync(HttpMethod.Post, "/api/v1/device/help-request", new JsonObject(),
            DeviceJson.Default.HelpRequestInfo, HubCall.Default, _stop?.Token ?? CancellationToken.None)
            ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
        Emit(s => s with { Help = new HelpState(help.Id, help.RaisedAt) });
    }

    public async Task WithdrawHelpAsync()
    {
        await deps.Hub.SendAsync(HttpMethod.Delete, "/api/v1/device/help-request", null, _stop?.Token ?? CancellationToken.None);
        Emit(s => s with { Help = null });
    }

    // Har sikl o'z istisnolarini o'zi ushlaydi; bekor qilish sikldan chiqish belgisi.
    private static async Task Run(Func<CancellationToken, Task> loop, CancellationToken ct)
    {
        try { await loop(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }

    private async Task HeartbeatLoopAsync(CancellationToken ct)
    {
        var backoff = new Backoff(_opts.HeartbeatBackoffMin, _opts.HeartbeatBackoffMax, _opts.Rng);
        var unauthorized = 0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var hb = await deps.Hub.SendJsonAsync(HttpMethod.Post, "/api/v1/device/heartbeat", new JsonObject(),
                    DeviceJson.Default.HeartbeatResponse, HubCall.Default, ct)
                    ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
                unauthorized = 0;
                backoff.Reset();
                // Overlay hub javobi bilan bir vaqtda yangilanadi: "online" paytida eskirgan lock ko'rinmaydi.
                deps.Overlay.ApplyHeartbeat(hb.Lesson);
                var help = hb.Lesson?.HelpRequest;
                Emit(s => s with
                {
                    Hub = HubState.Online,
                    LastSeenAt = _clock.WallMs,
                    LessonId = hb.Lesson?.Id,
                    Help = help == null ? null : new HelpState(help.Id, help.RaisedAt),
                });
                await Sleep(_opts.Heartbeat, ct);
            }
            catch (Exception e)
            {
                if (ct.IsCancellationRequested) return;
                var hub = Classify(e, ref unauthorized);
                Emit(s => s with { Hub = hub });
                await Sleep(hub == HubState.Rejected ? _opts.RejectedProbe : backoff.Next(), ct);
            }
        }
    }

    // TLS xatosi ishonchni yumshatmaydi: holat ko'rsatiladi va urinish odatdagi backoff bilan davom etadi (hub qayta ishga
    // tushganda handshake uzilishi ham shu holatga tushishi mumkin, u keyingi muvaffaqiyatli heartbeat bilan tozalanadi).
    // Ketma-ket ikki 401 (HubClient bir marta qayta imzolagandan keyin): qurilma hub tomonidan rad etilgan.
    private static HubState Classify(Exception e, ref int unauthorized)
    {
        if (e is HubException { Kind: HubErrorKind.Tls })
        {
            unauthorized = 0;
            return HubState.TlsError;
        }
        if (e is HubException { Kind: HubErrorKind.Http, Status: 401 }) return ++unauthorized >= 2 ? HubState.Rejected : HubState.Offline;
        unauthorized = 0;
        return HubState.Offline;
    }

    // Buyruqlar faqat heartbeat muvaffaqiyatli bo'lgandan keyin olinadi (qayta ulanishda eskirgan lock ko'rinmasin):
    // rad etilgan, TLS xatosi bor yoki offline qurilma poll qilmaydi, heartbeat tiklangach davom etadi.
    private async Task PollLoopAsync(CancellationToken ct)
    {
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        var source = deps.Source ?? new LongPollSource(deps.Hub, _opts.PollWaitSeconds);
        while (!ct.IsCancellationRequested)
        {
            try
            {
                while (HubState != HubState.Online)
                {
                    ct.ThrowIfCancellationRequested();
                    await Sleep(PollGate, ct);
                }
                await deps.Commands.FlushReceiptsAsync(ct);
                var batch = await source.NextAsync(ct);
                backoff.Reset();
                if (batch.Count > 0)
                {
                    await deps.Commands.HandleBatchAsync(batch, ct);
                    Emit(s => s);
                }
            }
            catch (Exception)
            {
                if (ct.IsCancellationRequested) return;
                await Sleep(backoff.Next(), ct);
            }
        }
    }

    // Capability faqat o'zgarganda yuboriladi (kalit tartibi bilan solishtiriladi).
    private async Task CapabilityLoopAsync(CancellationToken ct)
    {
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        string? sent = null;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var report = Capabilities.Build(await deps.Facts(ct));
                var key = report.ToJsonString();
                if (key != sent)
                {
                    await deps.Hub.SendAsync(HttpMethod.Put, "/api/v1/device/capabilities", report, ct);
                    sent = key;
                }
                backoff.Reset();
                Emit(s => s);
                await Sleep(_opts.CapabilityCheck, ct);
            }
            catch (Exception)
            {
                if (ct.IsCancellationRequested) return;
                await Sleep(TimeSpan.FromTicks(Math.Min(backoff.Next().Ticks, _opts.CapabilityCheck.Ticks)), ct);
            }
        }
    }

    private async Task OverlayLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            await Sleep(_opts.OverlayTick, ct);
            if (ct.IsCancellationRequested) return;
            // Ijara tushishi hech narsaga bog'liq bo'lmasligi kerak: xato sikl'ni o'ldirmaydi.
            try
            {
                deps.Overlay.Tick();
                Emit(s => s);
            }
            catch (Exception) { }
        }
    }

    // O'zgarish va overlay ko'rinishi bir qulf ostida o'qiladi: eski ko'rinish yangisidan keyin chiqmaydi.
    // Ishga tushish tartibi: agent qulfi → overlay qulfi (overlay `onChange`ni o'z qulfisiz chaqiradi, shuning uchun halqa yo'q).
    private void Emit(Func<AgentStatus, AgentStatus> change)
    {
        lock (_gate)
        {
            _status = change(_status) with
            {
                Overlay = deps.Overlay.View,
                OverlayRemainingMs = deps.Overlay.RemainingMs,
                Enforcement = Level(),
            };
            if (_status == _lastEmitted) return;
            _lastEmitted = _status;
            // UI xatosi agentni to'xtatmasin.
            try { deps.Ui.Publish(_status); }
            catch (Exception) { }
        }
    }

    // Daraja manbai xato bersa yumshoq deb hisoblanadi: holat chiqishi to'xtamasin.
    private Enforcement Level()
    {
        try { return deps.Enforcement?.Invoke() ?? Enforcement.Soft; }
        catch (Exception) { return Enforcement.Soft; }
    }

    // Bekor qilinsa kutish tugaydi (istisnosiz): sikl o'zi shartni qayta tekshiradi.
    private static async Task Sleep(TimeSpan delay, CancellationToken ct)
    {
        try { await Task.Delay(delay, ct); }
        catch (OperationCanceledException) { }
    }
}
