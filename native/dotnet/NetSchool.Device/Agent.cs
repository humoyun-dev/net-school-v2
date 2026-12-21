using System.Diagnostics;
using System.Globalization;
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
    // Ko'rsatuv oynasi: qulfni tekshirish va hubdan holat tasdig'i (`ShowController.TickAsync`).
    public TimeSpan ShowTick { get; init; } = TimeSpan.FromSeconds(1);
    // Heartbeat tez qayta uriniladi (Task 10): u hub holatining yagona egasi, uzilish qisqa bo'lsa darhol tiklanishi kerak.
    public TimeSpan HeartbeatBackoffMin { get; init; } = TimeSpan.FromMilliseconds(250);
    public TimeSpan HeartbeatBackoffMax { get; init; } = TimeSpan.FromMilliseconds(1500);
    // Shuncha ketma-ket heartbeat xatosidan keyin (hub uzoq o'chgan yoki TLS noto'g'ri sozlangan) tez qayta urinish `BackoffMin`-`BackoffMax`
    // ga o'tadi: minglab kompyuter hubni sekundiga minglab handshake bilan urmasin. Birinchi muvaffaqiyatda tez tartibga qaytadi.
    public int HeartbeatFastRetries { get; init; } = 3;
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
    // Berilmasa miniatura yuborilmaydi (holat `off`).
    public IThumbnailStream? Thumbnails { get; init; }
    public IClock? Clock { get; init; }
    // Berilmasa ekran yozilmaydi (heartbeat `?recording=...` so'ramaydi, capability'da kalit yo'q).
    public Recorder? Recorder { get; init; }
    // Spool'ni hubga bo'shatadi (agent umri davomida, darsdan mustaqil).
    public SpoolUploader? RecordingUpload { get; init; }
    // Hub vaqti (ms): ruxsat muddati shu soat bilan o'lchanadi. Berilmasa `Clock.WallMs`.
    public Func<long>? HubTime { get; init; }
    // Berilmasa o'qituvchi ekrani ochilmaydi.
    public ShowController? Show { get; init; }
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
    private AgentStatus? _toPublish;
    private bool _publishing;
    private Task _pump = Task.CompletedTask;
    // Miniatura (Companion `agent.ts`): hub yo'riqnomasi va capability holati. Hammasi `_gate` ostida.
    private ThumbnailDirective? _directive;
    private string _thumbnailCapability = "available";
    // Dars almashsa avval `Stop` (hub soketni eski doiraga bog'lagan).
    private Guid? _directiveLesson;
    // Ekran yozuvi (Companion `agent.ts`): ruxsat tugashidan oldin to'xtatish taymeri va uzilishlar hisobi (poll/capability xatosi).
    private CancellationTokenSource? _recordingTimer;
    private int _disconnects;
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
        deps.RecordingUpload?.Start();
        Emit(s => s);
        _loops = [Run(HeartbeatLoopAsync, stop.Token), Run(PollLoopAsync, stop.Token), Run(CapabilityLoopAsync, stop.Token), Run(OverlayLoopAsync, stop.Token), Run(ShowLoopAsync, stop.Token)];
    }

    // Hamma hub so'rovlari (heartbeat, capability, long-poll, kvitansiya) bekor qilinadi: chiqish yoki o'chirish kutib qolmaydi.
    public async Task StopAsync()
    {
        var stop = _stop;
        if (stop == null) return;
        await stop.CancelAsync();
        await Task.WhenAll(_loops);
        // Sikllar tugadi: endi hech narsa oqimni qayta ishga tushirmaydi.
        deps.Thumbnails?.Stop();
        deps.Show?.Stop();
        await StopRecordingAsync();
        if (deps.RecordingUpload is { } upload) await upload.StopAsync();
        await deps.Commands.DrainAsync();
        // Sekin UI to'xtatishni cheksiz ushlab turmasin.
        Task pump;
        lock (_gate) pump = _pump;
        await Task.WhenAny(pump, Task.Delay(TimeSpan.FromSeconds(2)));
        _loops = [];
        _stop = null;
        stop.Dispose();
    }

    // Xizmat: o'quvchi oynasi uzoq vaqt ulanmagan (true) yoki qayta ulandi (false).
    public void ReportUi(bool down) => Emit(s => s with { UiDown = down });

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
        var fast = new Backoff(_opts.HeartbeatBackoffMin, _opts.HeartbeatBackoffMax, _opts.Rng);
        var slow = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        var unauthorized = 0;
        var failures = 0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                // Poll/capability xatosi heartbeat javobi kutilayotganda bo'lsa, eskirgan ruxsat yozuvni qayta boshlamasin.
                var requested = Stopwatch.GetTimestamp();
                var disconnects = Volatile.Read(ref _disconnects);
                var path = deps.Recorder != null ? "/api/v1/device/heartbeat?recording=visible-lesson" : "/api/v1/device/heartbeat";
                var hb = await deps.Hub.SendJsonAsync(HttpMethod.Post, path, new JsonObject(),
                    DeviceJson.Default.HeartbeatResponse, HubCall.Default, ct)
                    ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
                unauthorized = 0;
                failures = 0;
                fast.Reset();
                slow.Reset();
                // Overlay hub javobi bilan bir vaqtda yangilanadi: "online" paytida eskirgan lock ko'rinmaydi.
                deps.Overlay.ApplyHeartbeat(hb.Lesson);
                if (ct.IsCancellationRequested) return;
                if (deps.Recorder is { } recorder) await ApplyRecordingAsync(recorder, hb.Lesson, requested, disconnects);
                var help = hb.Lesson?.HelpRequest;
                Emit(s =>
                {
                    // Dars yo'riqnomasi birinchi; darssiz admin kuzatuvi yuqori darajadagi yo'riqnoma beradi.
                    var directive = hb.Lesson?.Thumbnails ?? hb.Thumbnails;
                    if (directive != null && hb.Lesson?.Id != _directiveLesson) deps.Thumbnails?.Stop();
                    (_directive, _directiveLesson) = (directive, hb.Lesson?.Id);
                    return s with
                    {
                        Hub = HubState.Online,
                        LastSeenAt = _clock.WallMs,
                        LessonId = hb.Lesson?.Id,
                        Help = help == null ? null : new HelpState(help.Id, help.RaisedAt),
                        Thumbnails = SyncThumbnails(),
                    };
                });
                // Holat (online, dars, overlay) chiqqandan keyin: ruxsat so'rovi uni kechiktirmaydi.
                await ApplyShowAsync(hb.Lesson?.Show, ct);
                await Sleep(_opts.Heartbeat, ct);
            }
            catch (Exception e)
            {
                if (ct.IsCancellationRequested) return;
                await StopRecordingAsync();
                // Hub bilan aloqa yo'q: o'qituvchi ekrani oynasi o'quvchini to'sib turmasin.
                await ApplyShowAsync(null, ct);
                var hub = Classify(e, ref unauthorized);
                Emit(s => s with { Hub = hub });
                failures++;
                await Sleep(hub == HubState.Rejected ? _opts.RejectedProbe : failures > _opts.HeartbeatFastRetries ? slow.Next() : fast.Next(), ct);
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
        var quick = TimeSpan.FromMilliseconds(_opts.PollWaitSeconds * 250.0);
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
                var started = System.Diagnostics.Stopwatch.GetTimestamp();
                var batch = await source.NextAsync(ct);
                // Hub `wait` ga rioya qilsa bo'sh javob uzoq kechikadi; darhol qaytgan bo'sh javob (wait e'tiborsiz) ham ish emas.
                var progress = batch.Count > 0 || System.Diagnostics.Stopwatch.GetElapsedTime(started) >= quick;
                if (batch.Count > 0)
                {
                    // Ta'sirsiz qolgan paket (masalan, rad etilgan ack): hub uni darhol qayta beradi, shuning uchun kutamiz.
                    progress = await deps.Commands.HandleBatchAsync(batch, ct);
                    Emit(s => s);
                }
                if (progress) backoff.Reset();
                else await Sleep(backoff.Next(), ct);
            }
            catch (Exception)
            {
                if (ct.IsCancellationRequested) return;
                Interlocked.Increment(ref _disconnects);
                await StopRecordingAsync();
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
                var report = Capabilities.Build(RecordingFacts(await deps.Facts(ct)));
                bool capabilityChanged;
                lock (_gate)
                {
                    var state = ThumbnailCapability(report);
                    capabilityChanged = state != _thumbnailCapability;
                    _thumbnailCapability = state;
                }
                var key = report.ToJsonString();
                if (key != sent)
                {
                    await deps.Hub.SendAsync(HttpMethod.Put, "/api/v1/device/capabilities", report, ct);
                    sent = key;
                }
                backoff.Reset();
                // Ruxsat berilsa/olinsa miniatura darhol mos holatga o'tadi. O'zgarmagan capability hub yopgan (4409) oqimni qayta
                // ochmaydi: uni faqat heartbeat yo'riqnomasi ochadi (aks holda tugagan dars uchun har tekshiruvda qayta ulanish bo'lardi).
                Emit(s => s with { Thumbnails = capabilityChanged ? SyncThumbnails() : ThumbnailStatus() });
                await Sleep(_opts.CapabilityCheck, ct);
            }
            catch (Exception)
            {
                if (ct.IsCancellationRequested) return;
                Interlocked.Increment(ref _disconnects);
                await StopRecordingAsync();
                await Sleep(TimeSpan.FromTicks(Math.Min(backoff.Next().Ticks, _opts.CapabilityCheck.Ticks)), ct);
            }
        }
    }

    private static string ThumbnailCapability(JsonObject report)
    {
        var state = report["capabilities"]?["classroom.thumbnails"]?["state"]?.GetValue<string>();
        return state is "available" or "requires_permission" ? state : "unsupported";
    }

    // `_gate` ostida chaqiriladi (Emit ichida). Oqim faqat capability `available` va yo'riqnoma bor bo'lganda ishlaydi.
    private string SyncThumbnails()
    {
        if (deps.Thumbnails is { } stream)
        {
            if (_directive is { } directive && _thumbnailCapability == "available") stream.Start(directive);
            else stream.Stop();
        }
        return ThumbnailStatus();
    }

    private string ThumbnailStatus() => _thumbnailCapability != "available" ? _thumbnailCapability : _directive != null ? "on" : "off";

    // Hub vaqti (ms): ruxsat muddati shu soat bilan o'lchanadi (qurilma soati noto'g'ri bo'lsa ham RequestSigner tuzatgan vaqt).
    private long HubNow => deps.HubTime?.Invoke() ?? _clock.WallMs;

    // Faqat `recordingLease` va dars birga kelganda yozuv boshlanadi. To'xtash vaqti `min(expiresAt - hozir, leaseMs - o'tgan) - 500 ms`:
    // treklarni yopish va oxirgi bo'lakni berish uchun ruxsat oxirida qisqa vaqt qoladi. Heartbeat'lar uzilsa yozuv shu taymer bilan o'zi to'xtaydi.
    private async Task ApplyRecordingAsync(Recorder recorder, HeartbeatLesson? lesson, long requested, int disconnects)
    {
        var lease = lesson?.RecordingLease;
        var remaining = 0L;
        if (lease != null && DateTimeOffset.TryParse(lease.ExpiresAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var expires))
            remaining = Math.Min(expires.ToUnixTimeMilliseconds() - HubNow, lease.LeaseMs - (long)Stopwatch.GetElapsedTime(requested).TotalMilliseconds);
        var stopIn = remaining - (long)RecordingLimits.StopMargin.TotalMilliseconds;
        if (lesson is { Id: var lessonId } && lease != null && stopIn > 0 && disconnects == Volatile.Read(ref _disconnects))
        {
            ArmRecordingStop(TimeSpan.FromMilliseconds(stopIn));
            var start = new RecordingStart(lessonId, lease.SegmentSeconds, lease.Fps, lease.MaxWidth, lease.BitrateKbps, (int)remaining);
            _ = Task.Run(async () =>
            {
                try { await recorder.StartAsync(start); }
                catch (Exception) { }
            });
        }
        else await StopRecordingAsync();
    }

    // Ko'rsatuv xatosi heartbeat holatini (hub online/offline) buzmaydi: controller o'z xatolarini o'zi ushlaydi.
    private async Task ApplyShowAsync(Guid? showId, CancellationToken ct)
    {
        if (deps.Show is not { } show) return;
        try { await show.OnHeartbeatAsync(showId, ct); }
        catch (Exception) when (!ct.IsCancellationRequested) { }
    }

    private async Task ShowLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            await Sleep(_opts.ShowTick, ct);
            if (ct.IsCancellationRequested || deps.Show is not { } show) return;
            try { await show.TickAsync(ct); }
            catch (Exception) when (!ct.IsCancellationRequested) { }
        }
    }

    private void ArmRecordingStop(TimeSpan after)
    {
        var next = new CancellationTokenSource();
        CancellationTokenSource? previous;
        lock (_gate)
        {
            previous = _recordingTimer;
            _recordingTimer = next;
        }
        previous?.Cancel();
        _ = Task.Delay(after, next.Token).ContinueWith(t =>
        {
            if (!t.IsCanceled) _ = StopRecordingAsync();
        }, TaskScheduler.Default);
    }

    // Sink'ning o'z chegarasi 500 ms; osilgan sink heartbeat'ni ham ushlab turmasin.
    private async Task StopRecordingAsync()
    {
        CancellationTokenSource? timer;
        lock (_gate)
        {
            timer = _recordingTimer;
            _recordingTimer = null;
        }
        timer?.Cancel();
        if (deps.Recorder is { } recorder) await Task.WhenAny(recorder.StopAsync(), Task.Delay(TimeSpan.FromSeconds(1)));
    }

    // Ekran olish uzilgan bo'lsa shuni ko'rsatamiz; aks holda spool bo'shatilayotgan/yig'ilayotgan bo'lsa shu (dars tugagan bo'lsa ham),
    // bo'sh bo'lsa olish holati.
    private string RecordingStatus()
    {
        var capture = deps.Recorder?.State ?? RecorderState.Off;
        if (capture == RecorderState.Unsupported) return "unsupported";
        return (deps.RecordingUpload?.State ?? SpoolUploaderState.Idle) switch
        {
            SpoolUploaderState.Uploading => "uploading",
            SpoolUploaderState.Buffering => "buffering",
            _ => capture == RecorderState.On ? "on" : "off",
        };
    }

    // Yozuvchisi bor agentda `classroom.recording` hisobotda bo'ladi (panel yozuv to'xtaganini ko'rsatadi); yo'q bo'lsa kalit yo'q.
    private PlatformFacts RecordingFacts(PlatformFacts facts) =>
        deps.Recorder is not { } recorder ? facts
        : recorder.State == RecorderState.Unsupported ? facts with { Recording = RecordingFact.CaptureFailed, RecordingFailure = recorder.Failure }
        : facts with { Recording = RecordingFact.Available };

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
    // Ishga tushish tartibi: agent qulfi -> overlay qulfi (overlay `onChange`ni o'z qulfisiz chaqiradi, shuning uchun halqa yo'q).
    // UI'ga berish qulfdan tashqarida va alohida vazifada: sekin quvur heartbeat va poll'ni to'xtatmaydi; kutayotgan holatlar
    // birlashtiriladi (UI doim eng so'nggisini oladi, tartib buzilmaydi).
    private void Emit(Func<AgentStatus, AgentStatus> change)
    {
        lock (_gate)
        {
            _status = change(_status) with
            {
                Overlay = deps.Overlay.View,
                OverlayRemainingMs = deps.Overlay.RemainingMs,
                Enforcement = Level(),
                Recording = RecordingStatus(),
            };
            if (_status == _lastEmitted) return;
            _lastEmitted = _status;
            _toPublish = _status;
            if (_publishing) return;
            _publishing = true;
            _pump = Task.Run(Pump);
        }
    }

    private void Pump()
    {
        for (;;)
        {
            AgentStatus next;
            lock (_gate)
            {
                if (_toPublish is not { } pending)
                {
                    _publishing = false;
                    return;
                }
                next = pending;
                _toPublish = null;
            }
            // UI xatosi agentni to'xtatmasin.
            try { deps.Ui.Publish(next); }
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
