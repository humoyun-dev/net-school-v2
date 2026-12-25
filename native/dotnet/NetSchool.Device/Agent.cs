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
    // Shuncha ketma-ket TLS xatosidan keyin (sertifikat/CA noto'g'ri sozlangan: hub qaytsa ham o'tmaydi) tez qayta urinish `BackoffMin`-`BackoffMax`
    // ga o'tadi: minglab kompyuter hubni sekundiga minglab handshake bilan urmasin. Hub o'chiq (tarmoq xatosi) bo'lsa tez backoff saqlanadi:
    // qaytganda holat 2 s ichida moslashishi kerak (D05). Birinchi muvaffaqiyatda tez tartibga qaytadi.
    public int HeartbeatFastRetries { get; init; } = 3;
    // Uzluksiz tarmoq xatosi cho'zilsa (noto'g'ri manzil, o'lik VLAN, TLS versiya mos kelmasligi ham tarmoq xatosi): `HeartbeatDegradeAfter` dan
    // keyin chegara `HeartbeatDegradeMax`, `HeartbeatDeepDegradeAfter` dan keyin `HeartbeatDeepDegradeMax`. Birinchi muvaffaqiyat yoki tarmoq
    // hodisasi tez tartibga qaytaradi. Birinchi 3 daqiqada 1,5 s saqlanadi (120 s uzilishdan keyin holat 2 s ichida moslashadi).
    public TimeSpan HeartbeatDegradeAfter { get; init; } = TimeSpan.FromMinutes(3);
    public TimeSpan HeartbeatDegradeMax { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan HeartbeatDeepDegradeAfter { get; init; } = TimeSpan.FromMinutes(30);
    public TimeSpan HeartbeatDeepDegradeMax { get; init; } = TimeSpan.FromSeconds(10);
    // Poll yiqilganda heartbeat shu oraliqda tasodifiy vaqtdan keyin tekshiriladi (hub o'lgan zahoti hamma agentning poll'i bir vaqtda uziladi).
    // `HeartbeatBackoffMax` dan mustaqil: backoff'ni o'zgartirish podaning yuk mezonini jimgina o'zgartirmasin.
    public TimeSpan PollFailureSpread { get; init; } = TimeSpan.FromSeconds(2);
    // Tarmoq hodisalari shu oynada ko'pi bilan bir marta qayta urinishni boshlaydi (VPN/Hyper-V/Wi-Fi tez-tez manzil o'zgartiradi).
    public TimeSpan NetworkEventWindow { get; init; } = TimeSpan.FromSeconds(2);
    public TimeSpan BackoffMin { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffMax { get; init; } = TimeSpan.FromSeconds(30);
    // Rad etilgan qurilma o'rtacha shuncha oralig'ida heartbeat bilan tekshiriladi (qayta ro'yxatdan o'tgan bo'lishi mumkin); [0,5x, 1,5x) jitter.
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
    // Topshiriqlar navbati: agent umri davomida, qayta ulanish va qayta ishga tushishda davom etadi.
    public SubmissionQueue? Submissions { get; init; }
    // Hub vaqti (ms): ruxsat muddati shu soat bilan o'lchanadi. Berilmasa `Clock.WallMs`.
    public Func<long>? HubTime { get; init; }
    // Berilmasa o'qituvchi ekrani ochilmaydi.
    public ShowController? Show { get; init; }
    // Tarmoq hodisalari; berilmasa faqat backoff.
    public INetworkSignal? Network { get; init; }
    // Yoqilgan imtihon shu faylda eslab qolinadi (hubsiz qayta yonsa ham yozuv davom etsin). Berilmasa faqat xotirada.
    public string? ExamFile { get; init; }
    // Veb siyosati va brauzer kengaytmasi tasdig'i; berilmasa siyosat olinmaydi va `web.filter` faktlardagidek qoladi.
    public PolicySync? Policy { get; init; }
}

// Qurilma sikllari (Companion `agent.ts`): heartbeat (hub holatining yagona egasi), buyruq long-poll, capability yangilash
// va overlay ijarasi. Yozuv, miniatura, namoyish va siyosat sikllari keyingi vazifalarda qo'shiladi.
public sealed class Agent
{
    // `_resume` uyg'otadi; bu faqat zaxira (signal yo'qolsa ham sikl 1 s ichida shartni qayta tekshiradi).
    private static readonly TimeSpan GateFallback = TimeSpan.FromSeconds(1);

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
    // Ekran yozuvi: ruxsat tugashidan oldin to'xtatish (imtihonda yangilash) taymeri va uzilishlar hisobi (poll/capability xatosi).
    private CancellationTokenSource? _recordingTimer;
    // Taymer bilan birga: amaldagi ruxsatning yo'riqnomasi va oxiri (monoton ms), `ResumeRecording` uchun.
    private (RecordingStart Start, long Until) _recording;
    private int _disconnects;
    // Yoqilgan imtihon (egasi qarori, 2026-12-25): hub uzilsa ham yozuv davom etadi. Uni faqat hub javobi o'zgartiradi (`KeepExam`). `_examSeen`: hub
    // oxirgi marta tasdiqlagan payt (monoton ms). `_examSaved`: fayldagi holat, uni faqat heartbeat sikli (va `Start`) o'qiydi va yozadi.
    private RecordingStart? _exam;
    private long _examSeen;
    private ExamHold? _examSaved;
    // Qayta ulanish (D05). `_heartbeats`: muvaffaqiyatli heartbeatlar soni (poll yiqilgach undan keyingisini kutadi). `_epoch`: tarmoq
    // hodisalari soni. `_resume`: heartbeat o'tdi (poll/capability uyg'onadi). `_kick`: heartbeat'ni kutmasdan uyg'otadi (tarmoq, poll yiqildi).
    // `_netAbort`: offline'da osilib qolgan so'rovlarni uzadi.
    private long _heartbeats;
    private long _epoch;
    // Poll backoff'ini qayta boshlash belgisi (tarmoq hodisasi, hub tiklandi) va poll uyqusini uzuvchi signal. Backoff ko'p oqimdan xavfsiz emas:
    // sikl o'zi `Reset` qiladi.
    private long _pollEpoch;
    private readonly Signal _recovered = new();
    // Yarim `MinValue`: `now - last` to'lib ketmasin.
    private long _lastNetworkTrigger = long.MinValue / 2;
    private long _lastSuccess = long.MinValue / 2;
    // Oyna ichida kelgan hodisa uchun bitta kechiktirilgan urinish kutilmoqda.
    private bool _trailing;
    private CancellationToken _stopping;
    private readonly Signal _resume = new();
    private readonly Signal _kick = new();
    private CancellationTokenSource _netAbort = new();
    private AgentStatus _status = new(HubState.Connecting, null, null, new OverlayView(false, null, null), 0, Enforcement.Soft, null, "off", "off");

    // Oxirgi qurilma heartbeat'i muvaffaqiyatli (yangilanishni tasdiqlash sharti, `SelfUpdate`).
    public bool Online => HubState == HubState.Online;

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
        _stopping = stop.Token;
        if (deps.Network != null) deps.Network.Changed += OnNetworkChanged;
        deps.Overlay.Restore();
        deps.RecordingUpload?.Start();
        deps.Submissions?.Start();
        Emit(s => s);
        // Hub hali javob bermagan: imtihon oxirgi ma'lum holat bo'yicha davom etadi, birinchi heartbeat uni tasdiqlaydi yoki to'xtatadi.
        if (deps.Recorder != null && LoadExam()) _ = HoldExamAsync();
        _loops = [Run(HeartbeatLoopAsync, stop.Token), Run(PollLoopAsync, stop.Token), Run(CapabilityLoopAsync, stop.Token), Run(OverlayLoopAsync, stop.Token), Run(ShowLoopAsync, stop.Token)];
    }

    // Hamma hub so'rovlari (heartbeat, capability, long-poll, kvitansiya) bekor qilinadi: chiqish yoki o'chirish kutib qolmaydi.
    public async Task StopAsync()
    {
        var stop = _stop;
        if (stop == null) return;
        if (deps.Network != null) deps.Network.Changed -= OnNetworkChanged;
        await stop.CancelAsync();
        await Task.WhenAll(_loops);
        // Sikllar tugadi: endi hech narsa oqimni qayta ishga tushirmaydi.
        deps.Thumbnails?.Stop();
        deps.Show?.Stop();
        await StopRecordingAsync();
        if (deps.RecordingUpload is { } upload) await upload.StopAsync();
        if (deps.Submissions is { } submissions) await submissions.StopAsync();
        await deps.Commands.DrainAsync();
        // Sekin UI to'xtatishni cheksiz ushlab turmasin.
        Task pump;
        lock (_gate) pump = _pump;
        await Task.WhenAny(pump, Task.Delay(TimeSpan.FromSeconds(2)));
        _loops = [];
        _stop = null;
        stop.Dispose();
    }

    // Poll yiqilganda heartbeat `[0, PollFailureSpread)` (2 s) ichida tasodifiy vaqtdan keyin tekshiriladi. Yuqori chegara: xona p95 <= 2 s ichida
    // tiklanishi kerak (ishlab chiqarishdagi 10 s heartbeat bilan 3 s yoyilish 0,5 s uzilishda buni buzardi). Pastki chegara: 300 agentda 100 ms
    // oraliqqa <= 10% urinish 2000 urug'ning 97,75% ida bajariladi (eng yomoni 35/300; `ReconnectChecks.KickSpread`), 1,5 s da esa ancha kam.
    // Qisqa uzilishda poll tiklanishi `spread - uzilish` gacha kechikadi (p95 ~ 0,95 * spread - uzilish).
    internal static TimeSpan KickDelay(AgentOptions o) => TimeSpan.FromTicks((long)(o.Rng.NextDouble() * o.PollFailureSpread.Ticks));

    // Kabel qaytdi yoki manzil o'zgardi: kutayotgan sikllar uyg'onadi, backoff qaytadan boshlanadi. Hodisalar birlashtiriladi: yaqinda muvaffaqiyatli
    // heartbeat bo'lgan online holatda e'tiborsiz; aks holda `NetworkEventWindow` ichida darhol bitta urinish, oyna ichida kelgan qolganlari
    // uchun oyna oxirida yana bitta (link ko'tarilib, manzil keyinroq kelganda "kabel qaytdi" hodisasi yutilmasin).
    private void OnNetworkChanged()
    {
        var now = _clock.MonotonicMs;
        var window = (long)_opts.NetworkEventWindow.TotalMilliseconds;
        var online = HubState == HubState.Online;
        long wait;
        lock (_gate)
        {
            if (online && now - _lastSuccess < window) return;
            wait = window - (now - _lastNetworkTrigger);
            if (wait <= 0) _lastNetworkTrigger = now;
            else if (_trailing) return;
            else _trailing = true;
        }
        if (wait <= 0) Reconnect();
        else _ = TrailingAsync(TimeSpan.FromMilliseconds(wait), _stopping);
    }

    private async Task TrailingAsync(TimeSpan wait, CancellationToken ct)
    {
        await Sleep(wait, ct);
        lock (_gate)
        {
            _trailing = false;
            _lastNetworkTrigger = _clock.MonotonicMs;
        }
        // Shu orada online bo'lgan bo'lsa urinishga hojat yo'q.
        if (!ct.IsCancellationRequested && HubState != HubState.Online) Reconnect();
    }

    // Offline paytida osilib qolgan so'rov (javob hech qachon kelmaydi) timeout'ni kutmay uziladi; online paytda ishlayotgan so'rovga tegilmaydi.
    private void Reconnect()
    {
        Interlocked.Increment(ref _epoch);
        Interlocked.Increment(ref _pollEpoch);
        if (HubState != HubState.Online)
        {
            CancellationTokenSource old;
            lock (_gate) (old, _netAbort) = (_netAbort, new CancellationTokenSource());
            old.Cancel();
            old.Dispose();
        }
        _kick.Set();
        _recovered.Set();
        PokeBackground();
    }

    // `_gate` ostida: almashtirilgan (dispose qilingan) manbaning `Token` i o'qilmasin.
    private CancellationToken NetToken
    {
        get { lock (_gate) return _netAbort.Token; }
    }

    // Yuklovchi va miniatura soketi o'z backoff'ini kutmasdan qayta uriniladi.
    private void PokeBackground()
    {
        deps.RecordingUpload?.Poke();
        deps.Submissions?.Poke();
        deps.Thumbnails?.Poke();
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
        var retry = new HeartbeatRetry(_opts, () => _clock.MonotonicMs);
        var unauthorized = 0;
        while (!ct.IsCancellationRequested)
        {
            var epoch = Volatile.Read(ref _epoch);
            TimeSpan delay;
            try
            {
                // Poll/capability xatosi heartbeat javobi kutilayotganda bo'lsa, eskirgan ruxsat yozuvni qayta boshlamasin.
                var requested = Stopwatch.GetTimestamp();
                var disconnects = Volatile.Read(ref _disconnects);
                var path = deps.Recorder != null ? "/api/v1/device/heartbeat?recording=visible-lesson" : "/api/v1/device/heartbeat";
                using var call = CancellationTokenSource.CreateLinkedTokenSource(ct, NetToken);
                var hb = await deps.Hub.SendJsonAsync(HttpMethod.Post, path, new JsonObject(),
                    DeviceJson.Default.HeartbeatResponse, HubCall.Default, call.Token)
                    ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body");
                unauthorized = 0;
                retry.Reset();
                // Overlay hub javobi bilan bir vaqtda yangilanadi: "online" paytida eskirgan lock ko'rinmaydi.
                deps.Overlay.ApplyHeartbeat(hb.Lesson);
                if (ct.IsCancellationRequested) return;
                if (deps.Recorder != null) await ApplyRecordingAsync(hb, requested, disconnects);
                var help = hb.Lesson?.HelpRequest;
                var wasOnline = HubState == HubState.Online;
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
                // Holat Online bo'lgach (poll shuni kutadi) hisoblagich oshadi va kutayotganlar uyg'onadi.
                lock (_gate) _lastSuccess = _clock.MonotonicMs;
                Interlocked.Increment(ref _heartbeats);
                _resume.Set();
                deps.Policy?.Hint(hb.Policy, ct);
                if (!wasOnline)
                {
                    Interlocked.Increment(ref _pollEpoch);
                    _recovered.Set();
                    PokeBackground();
                }
                // Holat (online, dars, overlay) chiqqandan keyin: ruxsat so'rovi uni kechiktirmaydi.
                await ApplyShowAsync(hb.Lesson?.Show, ct);
                delay = _opts.Heartbeat;
            }
            catch (Exception e)
            {
                if (ct.IsCancellationRequested) return;
                var hub = Classify(e, ref unauthorized);
                // Hub javob berdi va bu qurilmani tanimadi (ro'yxatdan chiqarilgan): bu uzilish emas, imtihon ham tugaydi.
                if (hub == HubState.Rejected) KeepExam(null);
                else SaveExam();
                await HoldExamAsync();
                // Hub bilan aloqa yo'q: o'qituvchi ekrani oynasi o'quvchini to'sib turmasin.
                await ApplyShowAsync(null, ct);
                Emit(s => s with { Hub = hub });
                delay = retry.Next(hub);
            }
            // Tarmoq hodisasi (so'rov paytida kelgan bo'lsa ham) backoff'ni qaytadan boshlaydi: birinchi urinish [0, 250 ms). Uxlayotgan heartbeat'ni
            // tarmoq hodisasi va yiqilgan poll ham uyg'otadi; poll yiqilishida urinish `KickDelay` bo'ylab yoyiladi.
            if (Volatile.Read(ref _epoch) != epoch)
            {
                retry.Reset();
                await Sleep(retry.Next(HubState.Offline), ct);
            }
            else
            {
                var slept = Stopwatch.GetTimestamp();
                if (await SleepOrWake(delay, _kick, ct))
                {
                    if (Volatile.Read(ref _epoch) != epoch)
                    {
                        retry.Reset();
                        delay = retry.Next(HubState.Offline);
                    }
                    else
                    {
                        // Poll yiqildi: urinish yoyiladi, lekin backoff kutishi allaqachon qisqaroq bo'lsa uzaytirilmaydi.
                        var remaining = delay - Stopwatch.GetElapsedTime(slept);
                        delay = TimeSpan.FromTicks(Math.Min(Math.Max(remaining.Ticks, 0), KickDelay(_opts).Ticks));
                    }
                    await Sleep(delay, ct);
                }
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

    // Buyruqlar faqat heartbeat muvaffaqiyatli bo'lgandan keyin olinadi (qayta ulanishda eskirgan lock ko'rinmasin): rad etilgan, TLS xatosi bor yoki
    // offline qurilma poll qilmaydi. Poll yiqilsa undan keyingi poll YANGI muvaffaqiyatli heartbeat'dan keyin bo'ladi (heartbeat, kvitansiya, poll
    // tartibi): heartbeat yiqilgan pollni ko'rib darhol tekshiriladi.
    private async Task PollLoopAsync(CancellationToken ct)
    {
        var backoff = new Backoff(_opts.BackoffMin, _opts.BackoffMax, _opts.Rng);
        var source = deps.Source ?? new LongPollSource(deps.Hub, _opts.PollWaitSeconds);
        var quick = TimeSpan.FromMilliseconds(_opts.PollWaitSeconds * 250.0);
        var after = 0L;
        var seenEpoch = Volatile.Read(ref _pollEpoch);
        // Tarmoq hodisasi yoki hub tiklanishi poll backoff'ini qaytadan boshlaydi (siklning o'zi, ko'p oqimdan xavfsiz emas).
        async Task Pause(TimeSpan delay)
        {
            if (await SleepOrWake(delay, _recovered, ct)) backoff.Reset();
        }
        while (!ct.IsCancellationRequested)
        {
            if (Volatile.Read(ref _pollEpoch) != seenEpoch)
            {
                seenEpoch = Volatile.Read(ref _pollEpoch);
                backoff.Reset();
            }
            try
            {
                await WaitHeartbeatAsync(after, ct);
                await deps.Commands.FlushReceiptsAsync(ct);
                var started = System.Diagnostics.Stopwatch.GetTimestamp();
                IReadOnlyList<JsonElement> batch;
                using (var call = CancellationTokenSource.CreateLinkedTokenSource(ct, NetToken))
                    batch = await source.NextAsync(call.Token);
                // Hub `wait` ga rioya qilsa bo'sh javob uzoq kechikadi; darhol qaytgan bo'sh javob (wait e'tiborsiz) ham ish emas.
                var progress = batch.Count > 0 || System.Diagnostics.Stopwatch.GetElapsedTime(started) >= quick;
                if (batch.Count > 0)
                {
                    // Ta'sirsiz qolgan paket (masalan, rad etilgan ack): hub uni darhol qayta beradi, shuning uchun kutamiz.
                    progress = await deps.Commands.HandleBatchAsync(batch, ct);
                    Emit(s => s);
                }
                if (progress) backoff.Reset();
                else await Pause(backoff.Next());
            }
            catch (Exception)
            {
                if (ct.IsCancellationRequested) return;
                Interlocked.Increment(ref _disconnects);
                await HoldExamAsync();
                after = Volatile.Read(ref _heartbeats);
                _kick.Set();
                await Pause(backoff.Next());
            }
        }
    }

    // `after` dan keyin kamida bitta heartbeat muvaffaqiyatli o'tguncha va holat Online bo'lguncha kutadi.
    private async Task WaitHeartbeatAsync(long after, CancellationToken ct)
    {
        for (;;)
        {
            ct.ThrowIfCancellationRequested();
            var resumed = _resume.Task;
            if (HubState == HubState.Online && Volatile.Read(ref _heartbeats) > after) return;
            await SleepOrWake(GateFallback, resumed, ct);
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
                var facts = await deps.Facts(ct);
                if (deps.Policy is { } web) facts = facts with { WebFilter = web.WebFilter };
                var report = Capabilities.Build(RecordingFacts(facts));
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
                await HoldExamAsync();
                var after = Volatile.Read(ref _heartbeats);
                await Sleep(TimeSpan.FromTicks(Math.Min(backoff.Next().Ticks, _opts.CapabilityCheck.Ticks)), ct);
                // Hub o'chiq bo'lsa capability ham heartbeat tiklanguncha urinmaydi.
                await WaitHeartbeatAsync(after, ct);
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

    // Darsli ijara (`lesson.recordingLease`) imtihon ijarasidan (`recordingLease`, darssiz) ustun. Dars yozuvi faqat ruxsat bilan: to'xtash vaqti
    // `min(expiresAt - hozir, leaseMs - o'tgan) - 500 ms` (treklarni yopish va oxirgi bo'lakni berish uchun ruxsat oxirida qisqa vaqt qoladi),
    // heartbeat'lar uzilsa shu taymer bilan o'zi to'xtaydi. Imtihon ijarasi esa "yoqiq" degani: `HoldExamAsync` uni hubsiz ham davom ettiradi.
    private async Task ApplyRecordingAsync(HeartbeatResponse hb, long requested, int disconnects)
    {
        KeepExam(hb.RecordingLease is { } on ? Directive(on, null, on.LeaseMs) : null);
        if (hb.Lesson is { RecordingLease: { } lease } lesson)
        {
            var remaining = 0L;
            if (Expiry(lease) is { } expires)
                remaining = Math.Min(expires - HubNow, lease.LeaseMs - (long)Stopwatch.GetElapsedTime(requested).TotalMilliseconds);
            var stopIn = remaining - (long)RecordingLimits.StopMargin.TotalMilliseconds;
            // Aks holda ruxsat muddati tugagan yoki shu orada uzilish bo'ldi.
            if (stopIn > 0 && disconnects == Volatile.Read(ref _disconnects))
            {
                var start = Directive(lease, lesson.Id, (int)remaining);
                ArmRecording(TimeSpan.FromMilliseconds(stopIn), start);
                LaunchRecording(start);
                return;
            }
        }
        await HoldExamAsync();
    }

    private static long? Expiry(RecordingLease lease) =>
        DateTimeOffset.TryParse(lease.ExpiresAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) ? at.ToUnixTimeMilliseconds() : null;

    private RecordingStart Directive(RecordingLease lease, Guid? lessonId, int leaseMs) =>
        new(lessonId, lease.SegmentSeconds, lease.Fps, lease.MaxWidth, lease.BitrateKbps, leaseMs)
        {
            // `expiresAt - leaseMs` — javob tuzilgandagi hub vaqti. `HubTime` bu yerga yaramaydi: undagi 5 s o'lik zona sakrab turishi mumkin.
            HubClock = Expiry(lease) - lease.LeaseMs - _clock.MonotonicMs,
            ExamAt = lessonId == null && DateTimeOffset.TryParse(lease.StartedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var exam)
                && exam.ToUnixTimeMilliseconds() is > 0 and var at ? at : null,
        };

    // Imtihon yoqiq bo'lsa yozuv davom etadi (hub bor-yo'qligidan qat'i nazar), aks holda to'xtaydi. UI ruxsat muddatini o'zi sanaydi (20 s), shuning
    // uchun muddat yarmida shu yerdan yangilanadi; ekran olish uzilgan bo'lsa (Win+L, UAC) `Recorder` qayta urinishi ham shu chaqiruvga tayanadi.
    private Task HoldExamAsync()
    {
        RecordingStart? exam;
        lock (_gate)
        {
            // Hub shuncha kun ko'rinmasa eskirgan bo'laklarni baribir olmaydi: maktabdan olib ketilgan kompyuter cheksiz yozavermasin.
            exam = _stopping.IsCancellationRequested || _clock.MonotonicMs - _examSeen > (long)RecordingLimits.ArchiveMaxAge.TotalMilliseconds ? null : _exam;
            if (exam != null) ArmRecording(TimeSpan.FromMilliseconds(exam.LeaseMs / 2), exam);
        }
        if (exam == null) return StopRecordingAsync();
        LaunchRecording(exam);
        return Task.CompletedTask;
    }

    // Hubning so'nggi javobi: imtihon yoqiq (`exam`) yoki o'chiq (null).
    private void KeepExam(RecordingStart? exam)
    {
        lock (_gate) (_exam, _examSeen) = (exam, _clock.MonotonicMs);
        SaveExam();
        if (exam != null || deps.ExamFile is not { } path) return;
        // Ishga tushganda o'qib bo'lmagan eslatma ham qolmasin.
        try { File.Delete(path); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return; }
        _examSaved = null;
    }

    // Faylga faqat o'zgarganda va soatiga bir marta yoziladi (`SeenAt`). Hubsiz ham chaqiriladi: uzilish paytida kompyuter soati o'zgarsa farq yangilanadi,
    // aks holda qayta yongach bo'laklar noto'g'ri vaqt bilan ketib, hub ularni rad etardi.
    private void SaveExam()
    {
        if (deps.ExamFile is not { } path) return;
        RecordingStart? exam;
        long seen;
        lock (_gate) (exam, seen) = (_exam, _examSeen);
        // Eslatmani faqat hub javobi o'chiradi (`KeepExam`): hubsiz "imtihon yo'q" fayl o'qilmagani bo'lishi ham mumkin.
        if (exam == null) return;
        try
        {
            var (mono, wall) = (_clock.MonotonicMs, _clock.WallMs);
            var clock = exam.HubClock ?? wall - mono;
            var hold = new ExamHold
            {
                ExamAt = exam.ExamAt, SegmentSeconds = exam.SegmentSeconds, Fps = exam.Fps, MaxWidth = exam.MaxWidth, BitrateKbps = exam.BitrateKbps,
                LeaseMs = exam.LeaseMs, HubOffsetMs = clock + mono - wall, SeenAt = clock + seen,
            };
            if (_examSaved is { } old && old with { HubOffsetMs = hold.HubOffsetMs, SeenAt = hold.SeenAt } == hold
                && Math.Abs(old.HubOffsetMs - hold.HubOffsetMs) < 1_000 && hold.SeenAt - old.SeenAt < 3_600_000) return;
            JsonFile.Write(path, hold, DeviceJson.Default.ExamHold);
            _examSaved = hold;
        }
        // Yozilmasa keyingi heartbeat qayta urinadi; xato hub uzilishi deb hisoblanmasin.
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // Qayta yonish: monoton soat yangidan boshlangan, hub vaqti kompyuter soati va saqlangan farqdan tiklanadi (bo'laklar noto'g'ri vaqt bilan ketsa hub
    // ularni rad etib, o'chirtirardi). shortcut: o'chiq turganda kompyuter soati o'zgargan bo'lsa farq xato, hub ulanguncha.
    private bool LoadExam()
    {
        if (deps.ExamFile is not { } path) return false;
        ExamHold? hold;
        try { hold = JsonFile.Read(path, DeviceJson.Default.ExamHold); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
        if (hold is not { SegmentSeconds: > 0 and <= 600, Fps: > 0 and <= 30, MaxWidth: > 0, BitrateKbps: > 0, LeaseMs: > 0 and <= 60_000 }) return false;
        var clock = _clock.WallMs + hold.HubOffsetMs - _clock.MonotonicMs;
        lock (_gate)
        {
            _exam = new RecordingStart(null, hold.SegmentSeconds, hold.Fps, hold.MaxWidth, hold.BitrateKbps, hold.LeaseMs) { HubClock = clock, ExamAt = hold.ExamAt };
            // Kompyuter sanasi orqada bo'lsa ham 7 kunlik chegara hozirdan sanaladi, abadiy cho'zilmaydi.
            _examSeen = Math.Min(hold.SeenAt - clock, _clock.MonotonicMs);
        }
        _examSaved = hold;
        return true;
    }

    // O'quvchi oynasi (qayta) ulandi: undan oldingi urinishlarda start `ui_unavailable` bilan yiqilgan bo'lishi mumkin. Ruxsat hali amalda
    // bo'lsa yozuv `Recorder` ning 30 s lik qayta urinishini kutmaydi (kirishdan keyin imtihon yozuvi kechikmasin).
    public void ResumeRecording()
    {
        RecordingStart start;
        lock (_gate)
        {
            var left = _recording.Until - _clock.MonotonicMs;
            if (_recordingTimer == null || left <= 0) return;
            start = _recording.Start with { LeaseMs = (int)left };
        }
        LaunchRecording(start, now: true);
    }

    private void LaunchRecording(RecordingStart start, bool now = false) => _ = Task.Run(async () =>
    {
        // Shu orada to'xtatilgan bo'lsa (hub o'chirdi, agent to'xtayapti) kechikkan start yozuvni qayta boshlamasin.
        lock (_gate) if (_recordingTimer == null) return;
        try { if (deps.Recorder is { } recorder) await recorder.StartAsync(start, now); }
        catch (Exception) { }
    });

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

    // `after` dan keyin: imtihon yoqiq bo'lsa u davom etadi (ruxsati yangilanadi), aks holda yozuv to'xtaydi.
    private void ArmRecording(TimeSpan after, RecordingStart start)
    {
        var next = new CancellationTokenSource();
        CancellationTokenSource? previous;
        lock (_gate)
        {
            previous = _recordingTimer;
            _recordingTimer = next;
            _recording = (start, _clock.MonotonicMs + start.LeaseMs);
        }
        previous?.Cancel();
        _ = Task.Delay(after, next.Token).ContinueWith(t =>
        {
            if (!t.IsCanceled) _ = HoldExamAsync();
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
                // Dars lease'i muddati va receipt'lar (yuborish fonda).
                _ = deps.Policy?.Tick(ct);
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

    // true: `wake` muddatdan oldin ishga tushdi (bekor qilinmagan).
    private static async Task<bool> SleepOrWake(TimeSpan delay, Task wake, CancellationToken ct)
    {
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var sleep = Task.Delay(delay, timer.Token);
        var first = await Task.WhenAny(sleep, wake);
        await timer.CancelAsync();
        return first == wake && !ct.IsCancellationRequested;
    }

    private static Task<bool> SleepOrWake(TimeSpan delay, Signal signal, CancellationToken ct) => SleepOrWake(delay, signal.Task, ct);

    // Bir martalik uyg'otuvchi: `Set` shu paytgacha olingan `Task` ni tugatadi va yangisini beradi.
    private sealed class Signal
    {
        private TaskCompletionSource _current = New();
        public Task Task => Volatile.Read(ref _current).Task;
        public void Set() => Interlocked.Exchange(ref _current, New()).TrySetResult();
        private static TaskCompletionSource New() => new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}

// Heartbeat xatosidan keyingi kutish. Hub o'chiq (tarmoq xatosi) bo'lsa dastlabki 3 daqiqa tez backoff (250 ms - 1,5 s): qaytganda holat 2 s ichida
// moslashadi. Uzluksiz xato cho'zilsa chegara kengayadi (5 s, 30 daqiqadan keyin 10 s): noto'g'ri manzil yoki o'lik VLAN soatlab hubni urmasin.
// Ketma-ket TLS xatosi (CA/sertifikat noto'g'ri, hub qaytsa ham o'tmaydi) `HeartbeatFastRetries` dan keyin sekin backoff'ga o'tadi.
internal sealed class HeartbeatRetry(AgentOptions o, Func<long> nowMs)
{
    private readonly Backoff _fast = new(o.HeartbeatBackoffMin, o.HeartbeatBackoffMax, o.Rng);
    private readonly Backoff _degraded = new(o.HeartbeatBackoffMin, o.HeartbeatDegradeMax, o.Rng);
    private readonly Backoff _deep = new(o.HeartbeatBackoffMin, o.HeartbeatDeepDegradeMax, o.Rng);
    private readonly Backoff _slow = new(o.BackoffMin, o.BackoffMax, o.Rng);
    private int _tls;
    private long? _failingSince;

    public void Reset()
    {
        _fast.Reset();
        _degraded.Reset();
        _deep.Reset();
        _slow.Reset();
        _tls = 0;
        _failingSince = null;
    }

    public TimeSpan Next(HubState state)
    {
        var now = nowMs();
        _failingSince ??= now;
        _tls = state == HubState.TlsError ? _tls + 1 : 0;
        // Rad etilgan qurilmalar bir vaqtda tekshirilmasin: [0,5x, 1,5x).
        if (state == HubState.Rejected) return TimeSpan.FromTicks((long)(o.RejectedProbe.Ticks * (0.5 + o.Rng.NextDouble())));
        if (_tls > o.HeartbeatFastRetries) return _slow.Next();
        var failing = TimeSpan.FromMilliseconds(now - _failingSince.Value);
        return (failing >= o.HeartbeatDeepDegradeAfter ? _deep : failing >= o.HeartbeatDegradeAfter ? _degraded : _fast).Next();
    }
}
