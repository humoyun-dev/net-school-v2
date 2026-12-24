using System.Collections.Concurrent;
using System.Diagnostics;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Threading.Channels;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;

namespace NetSchool.Service;

// Agentning `IStudentUi` si quvur orqali: bitta ulanishga xizmat qiladi (`RunAsync`). UI ning birinchi xabari `hello`,
// shundan keyin oxirgi holat qayta yuboriladi (agent faqat o'zgarishni beradi). UI faqat `rendered`, `help`, `thumbnail`, `thumbnailNone`, yozuv javoblarini (`recordingStarted`, `recordingSegment`, `recordingFailed`, `recordingStopped`), `saveReply` va `submit` yuboradi;
// boshqa tur, bayt tashimaydigan turdagi bayt yoki buzilgan kadr InvalidDataException bilan ulanishni uzadi.
// `captureThumbnail` so'rovi va `thumbnail`/`thumbnailNone` javobi ham shu yerda (UI faqat so'ralganda kadr oladi).
// Chiqish navbati yozuvchi oqimda: `Publish` bloklamaydi, holatlar birlashtiriladi, osilib qolgan UI 5 s dan keyin uziladi.
internal sealed class PipeStudentUi : IStudentUi, IShowChannel, IFileSaver
{
    private static readonly TimeSpan WriteTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan HelloTimeout = TimeSpan.FromSeconds(10);

    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<Guid, TaskCompletionSource<bool>> _pending = new();
    private AgentStatus? _status;
    // `_status` saqlangan vaqt (monoton). Ijara qoldig'i UI ga yozilganda shuncha kamaytiriladi: agent to'xtab, quvur tirik
    // qolsa ham qayta ulangan UI eski qiymat bilan yangi hisobni boshlamasin (lock ijaradan uzoq turmasin).
    private long _statusAt;
    private bool _statusQueued;
    // Joriy ulanishning chiqish navbati; `null` elementi "oxirgi holatni yubor" belgisi.
    private Channel<PipeMessage?>? _out;

    // Kutilayotgan `captureThumbnail` so'rovlari (id -> javob). Kadr faqat shu yerda va quvurda, xotirada.
    private readonly ConcurrentDictionary<long, TaskCompletionSource<byte[]?>> _captures = new();
    private long _captureId;

    private int _helpBusy;
    // Agent ishga tushmagan sabab (profil yo'q/buzilgan). Holat kelgach bekor bo'ladi.
    private EnrollmentIssue? _enrollment;
    private WallpaperMessage? _wallpaper;

    public Func<HelpAction, Task>? Help { get; set; }

    // Ko'rsatuv oynasi: UI `showFailed` yuborsa (xizmat sababini filtrlaydi) yoki quvur uzilsa (UI yo'q) `ShowController` xabardor qilinadi.
    public Action<Guid>? ShowFailed { get; set; }
    // `showFailed{session}`: oyna Windows sessiyasi qulfi tufayli yopilgan va endi ochildi.
    public Action<Guid>? ShowResume { get; set; }
    public Action? ViewerLost { get; set; }
    public Action<string>? ShowLog { get; set; }

    // Dars fayllari: bir vaqtda bitta saqlash, har xabarga UI javobi (`saveReply`).
    private static readonly TimeSpan SaveTimeout = TimeSpan.FromMinutes(2);
    private readonly SemaphoreSlim _saveTurn = new(1, 1);
    private (long Id, TaskCompletionSource<SaveReplyMessage> Reply)? _save;
    private long _saveId;
    // Topshiriq bo'laklari shu navbatga yoziladi (agent ishga tushgach; yo'q bo'lsa rad etiladi). Natijalar egasiga shu yerdan boradi.
    private SubmissionQueue? _submissions;
    public SubmissionQueue? Submissions
    {
        get => _submissions;
        set
        {
            _submissions = value;
            SendResults();
        }
    }
    // Ulangan UI ning foydalanuvchisi (quvur sessiyasining SID i, xabardan emas) va shu ulanishda yuborilgan natijalar.
    private string? _user;
    private readonly HashSet<Guid> _sent = [];

    // Ekran yozuvi: UI bo'laklarni quvurdan beradi, xizmat spool'ga yozadi (UI diskka yozmaydi, fayl yo'li bermaydi).
    private readonly Lock _recGate = new();
    private RecordingRun? _rec;
    private long _recGen;
    public IClock Clock { get; init; } = new DeviceClock();
    public RecordingSpool? Spool { get; set; }
    // Spool keyinroq tayyor bo'lishi mumkin (papkalar xizmat ishga tushgach tayyorlanadi): har safar joriy qiymat o'qiladi.
    public Func<RecordingSpool?>? SpoolSource { get; set; }
    private RecordingSpool? CurrentSpool => SpoolSource?.Invoke() ?? Spool;
    // Yozuv boshlangandan keyin UI olishni to'xtatdi yoki uzildi (belgi yo'qoldi, quvur uzildi): `Recorder` shundan holatni o'zgartiradi.
    public Action<string>? RecordingFailed { get; set; }
    // UI ulandi (`hello` dan keyin): kutib turgan yozuv shu zahoti boshlanishi mumkin.
    public Action? UiConnected { get; set; }
    // Xato sabablari uchun (bayt va yo'lsiz qisqa kod); xizmat jurnaliga boradi.
    public Action<string>? RecordingLog { get; set; }

    private sealed class RecordingRun(long gen, RecordingStart start, IClock clock)
    {
        public long Gen { get; } = gen;
        // null: darssiz (imtihon) yozuvi — bo'lak darsga bog'lanmaydi.
        public Guid? Lesson { get; } = start.LessonId;
        public long? ExamAt { get; } = start.ExamAt;
        public int SegmentSeconds { get; } = start.SegmentSeconds;
        // Har heartbeat'da yangilanadi: hub soati surilsa yoki uzoq yozuvda soatlar farqi yig'ilsa keyingi bo'laklar to'g'ri belgilanadi.
        public long? HubClock { get; set; } = start.HubClock;
        public long StartedMono { get; } = clock.MonotonicMs;
        // Devor va monoton soat farqi (oxirgi qabul qilingan bo'lakda): o'zgarsa kompyuter soati surilgan.
        public long ClockOffset { get; set; } = clock.WallMs - clock.MonotonicMs;
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Stopped { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool Running { get; set; }
        // `recordingStop` bu sessiya uchun allaqachon yuborilgan (ikki marta yuborilmaydi).
        public bool StopSent { get; set; }
        public long LastMono { get; set; } = long.MinValue;
    }

    // UI belgini chizib ko'rsatgach (`recordingStarted`) tugaydi; UI yo'q, muddat yoki UI xatosi bo'lsa sabab kodi bilan InvalidOperationException.
    public async Task StartRecordingAsync(RecordingStart start, TimeSpan timeout, CancellationToken ct)
    {
        lock (_gate)
            if (_out == null) throw new InvalidOperationException("ui_unavailable");
        // Spool yo'q yoki zanjiri ishonchsiz: yozuv boshlanmaydi (belgi chizilmaydi, kadr olinmaydi), `degraded: capture_failed:spool_unavailable`,
        // Recorder 30 s dan keyin qayta uradi. Ma'lumotnoma qulf ostida emas o'qiladi va tekshiruv (ACL/fayl tizimi IO) qulfdan tashqarida: u
        // holat, yordam va quvur yozuvini to'smasin.
        var spool = CurrentSpool;
        try { spool?.Verify(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw new InvalidOperationException("spool_unavailable"); }
        if (spool == null) throw new InvalidOperationException("spool_unavailable");
        RecordingRun run;
        lock (_gate)
        {
            if (_out == null) throw new InvalidOperationException("ui_unavailable");
            lock (_recGate)
            {
                if (_rec is { } old) _out.Writer.TryWrite(new RecordingStopMessage { Gen = old.Gen });
                run = _rec = new RecordingRun(++_recGen, start, Clock);
            }
            _out.Writer.TryWrite(new RecordingStartMessage
            {
                Gen = run.Gen, SegmentSeconds = start.SegmentSeconds, Fps = start.Fps, MaxWidth = start.MaxWidth, BitrateKbps = start.BitrateKbps, LeaseMs = start.LeaseMs,
            });
        }
        try
        {
            // `Running` UI tasdig'i kelgan zahoti `recordingStarted` ishlovchisida qo'yiladi (bo'lak undan oldin qabul qilinmaydi).
            await run.Started.Task.WaitAsync(timeout, ct);
        }
        catch (TimeoutException)
        {
            await AbortRecordingAsync(run);
            throw new InvalidOperationException("start_timeout");
        }
        catch (OperationCanceledException)
        {
            await AbortRecordingAsync(run);
            throw;
        }
        catch (Exception)
        {
            lock (_recGate) if (ReferenceEquals(_rec, run)) _rec = null;
            throw;
        }
    }

    // Ishlab turgan (UI tasdiqlagan) yozuv muddatini UI ga yetkazadi; yozuv yo'q yoki hali boshlanmagan bo'lsa hech narsa.
    public void RenewRecording(int leaseMs, long? hubClock = null)
    {
        lock (_gate)
            lock (_recGate)
                if (_out != null && _rec is { Running: true } run)
                {
                    run.HubClock = hubClock ?? run.HubClock;
                    _out.Writer.TryWrite(new RecordingLeaseMessage { Gen = run.Gen, LeaseMs = leaseMs });
                }
    }

    // `recordingStop` yuboradi va UI oxirgi bo'lakni berib yopilishini `timeout` gacha kutadi (kechikkan bo'lak shu vaqtgacha qabul qilinadi).
    public async Task StopRecordingAsync(TimeSpan timeout)
    {
        RecordingRun? run;
        lock (_recGate) run = _rec;
        if (run == null) return;
        await AbortRecordingAsync(run, timeout);
    }

    private async Task AbortRecordingAsync(RecordingRun run, TimeSpan? wait = null)
    {
        lock (_gate)
            lock (_recGate)
                if (!run.StopSent)
                {
                    run.StopSent = true;
                    _out?.Writer.TryWrite(new RecordingStopMessage { Gen = run.Gen });
                }
        // Hali boshlanmagan (UI belgi chizmagan) sessiyani kutish yo'q: start darhol bekor qilinadi, `recordingStop` UI ga baribir ketadi.
        bool started;
        lock (_recGate) started = run.Running;
        if (wait is { } timeout && started)
            try { await run.Stopped.Task.WaitAsync(timeout); }
            catch (TimeoutException) { }
        lock (_recGate) if (ReferenceEquals(_rec, run)) _rec = null;
        run.Started.TrySetCanceled();
    }

    // UI yozuvni to'xtatdi yoki ulanish uzildi: boshlangan bo'lsa `Recorder` xabardor qilinadi.
    private void RecordingEnded(RecordingRun run, string reason)
    {
        bool wasRunning;
        lock (_recGate)
        {
            wasRunning = run.Running;
            run.Running = false;
            if (ReferenceEquals(_rec, run)) _rec = null;
        }
        run.Stopped.TrySetResult();
        if (!run.Started.Task.IsCompleted) run.Started.TrySetException(new InvalidOperationException(reason));
        else if (wasRunning) RecordingFailed?.Invoke(reason);
    }

    // Bo'lak faqat shu yozuv sessiyasi uchun, xizmat bergan darsga yoziladi: UI dars identifikatorini, fayl nomini yoki yo'lini bermaydi.
    private async Task AcceptSegmentAsync(RecordingSegmentMessage segment, byte[] bytes)
    {
        RecordingRun? run;
        long? hubClock;
        lock (_recGate) (run, hubClock) = (_rec, _rec?.HubClock);
        var now = Clock.WallMs;
        var mono = Clock.MonotonicMs;
        var offset = now - mono;
        // UI `recordingStarted` yuborguncha (belgi tasdiqlanmaguncha) bo'lak qabul qilinmaydi; to'xtatilayotgan (`Stopping`) sessiyaga esa oxirgi bo'lak.
        if (run == null || run.Gen != segment.Gen || !run.Running) return;
        // Ishlab turgan sessiya paytida spool ajratildi (tozalagich tekshiruvi yiqildi): Add yiqilgandek, UI to'xtatiladi va Recorder `degraded` bo'ladi.
        // Aks holda belgi ko'rinib, kadrlar olinib, har bo'lak jim tashlanardi.
        if (CurrentSpool is not { } spool)
        {
            SpoolLost(run, "spool detached");
            return;
        }
        // UI bo'lak boshini kompyuter soatida beradi, tekshiruv va tartib esa monoton soatda: soat yozuv paytida surilsa ham bo'lak yo'qolmaydi.
        // Bo'lak ichida surilgan bo'lsa boshi eski soatda: tugashini hozirga yaqin chiqaradigan farq olinadi.
        if (segment.StartedAt is < 0 or > long.MaxValue / 2 || segment.DurationMs < 1 || segment.DurationMs > run.SegmentSeconds * 1000L + 5_000)
        {
            RecordingLog?.Invoke("recording: segment rejected (time)");
            return;
        }
        var ended = segment.StartedAt + segment.DurationMs - mono;
        var started = segment.StartedAt - (Math.Abs(ended - run.ClockOffset) < Math.Abs(ended - offset) ? run.ClockOffset : offset);
        // Sessiya boshlanishidan oldin emas, kelajakda emas, oldingi bo'lakdan keyin.
        if (started < run.StartedMono - 1_000 || started > mono + 5_000 || started <= run.LastMono)
        {
            RecordingLog?.Invoke("recording: segment rejected (time)");
            return;
        }
        // Spool'ga (va hubga) hub soatida: kompyuter soati noto'g'ri bo'lsa hub bo'lakni ruxsatdan tashqarida deb rad etar, u o'chirilardi.
        var startedAt = started + (hubClock ?? offset);
        try
        {
            await Task.Run(() => spool.Add(run.Lesson, startedAt, segment.DurationMs, bytes, run.ExamAt));
            (run.LastMono, run.ClockOffset) = (started, offset);
        }
        catch (Exception e) when (e is InvalidDataException)
        {
            RecordingLog?.Invoke($"recording: segment rejected ({e.GetType().Name})");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Spool'ga yozib bo'lmadi (zanjir ishonchsiz, disk): kadr olishni davom ettirib har bo'lakni tashlamaymiz. UI to'xtatiladi, Recorder `degraded`
            // holatga o'tadi va 30 s da (start'da qayta tekshiruv bilan) qayta uriniladi. Quvur seansi saqlanadi.
            SpoolLost(run, $"spool unavailable ({e.GetType().Name})");
        }
    }

    // Spool yozuv paytida yaroqsiz bo'ldi: kod jurnalga (payloadsiz), UI ga stop, Recorder'ga `spool_unavailable`. Quvur seansi saqlanadi.
    private void SpoolLost(RecordingRun run, string why)
    {
        RecordingLog?.Invoke($"recording: {why}");
        lock (_gate) _out?.Writer.TryWrite(new RecordingStopMessage { Gen = run.Gen });
        RecordingEnded(run, "spool_unavailable");
    }

    // UI dan ekran kadrini so'raydi (JPEG) yoki null: UI ulanmagan, `thumbnailNone`, bo'sh kadr, muddat yoki uzilish. Har so'rov o'z `id`
    // si bilan: kechikkan eski javob keyingi so'rovga o'tmaydi. `ct` bekor qilinsa OperationCanceledException.
    public async Task<byte[]?> CaptureThumbnailAsync(int maxWidth, TimeSpan timeout, CancellationToken ct)
    {
        var reply = new TaskCompletionSource<byte[]?>(TaskCreationOptions.RunContinuationsAsynchronously);
        long id;
        lock (_gate)
        {
            if (_out == null) return null;
            id = ++_captureId;
            _captures[id] = reply;
            _out.Writer.TryWrite(new CaptureThumbnailMessage { Id = id, MaxWidth = maxWidth });
        }
        try
        {
            return await reply.Task.WaitAsync(timeout, ct);
        }
        catch (TimeoutException)
        {
            return null;
        }
        finally
        {
            _captures.TryRemove(id, out _);
        }
    }

    // Ko'rsatuv: UI ulanmagan bo'lsa `Open` false beradi (oyna ochilmaydi). Navbatga yoziladi, bloklamaydi; token faqat shu kadrda.
    public bool Open(ShowGrant grant)
    {
        lock (_gate)
        {
            if (_out == null) return false;
            return _out.Writer.TryWrite(new ShowOpenMessage { ShowId = grant.ShowId, Role = grant.Role, Origin = grant.Origin, Url = grant.Url, Token = grant.Token, ClockOffsetMs = grant.ClockOffsetMs, Address = grant.Address });
        }
    }

    public void Close(Guid showId)
    {
        lock (_gate) _out?.Writer.TryWrite(new ShowCloseMessage { ShowId = showId });
    }

    public void Confirm(Guid showId)
    {
        lock (_gate) _out?.Writer.TryWrite(new ShowConfirmMessage { ShowId = showId });
    }

    // UI ulangan va `hello` yuborgan.
    public bool Connected
    {
        get { lock (_gate) return _out != null; }
    }

    // Ulanish uzilsa (EOF, quvur xatosi, bekor qilish) jim tugaydi; protokol buzilsa InvalidDataException. Oqimni yopmaydi:
    // quvurni chaqiruvchi uzadi. Ulanish tugaganda kutilayotgan hamma xabar `false` oladi.
    public async Task RunAsync(Stream link, CancellationToken ct, string? userSid = null)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var outbox = Channel.CreateUnbounded<PipeMessage?>(new UnboundedChannelOptions { SingleReader = true });
        var writer = Task.CompletedTask;
        try
        {
            // Jim turgan ulanish yagona quvur nusxasini band qilib turmasin.
            using (var hello = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                hello.CancelAfter(HelloTimeout);
                PipeMessage first;
                try { (first, _) = await NextAsync(link, hello.Token); }
                catch (OperationCanceledException) when (!stop.IsCancellationRequested) { throw new InvalidDataException("UI 10 s ichida hello yubormadi"); }
                if (first is not HelloMessage) throw new InvalidDataException("UI ning birinchi xabari hello emas");
            }
            lock (_gate)
            {
                _out = outbox;
                _user = userSid;
                _sent.Clear();
                _statusQueued = _status != null && outbox.Writer.TryWrite(null);
                if (_enrollment is { } issue) outbox.Writer.TryWrite(new EnrollmentMessage { Issue = issue });
                if (_wallpaper is { } wallpaper) outbox.Writer.TryWrite(wallpaper);
            }
            writer = WriteLoopAsync(link, outbox.Reader, stop);
            SendResults();
            UiConnected?.Invoke();
            while (true)
            {
                var (message, bytes) = await NextAsync(link, stop.Token);
                switch (message)
                {
                    case RenderedMessage r:
                        if (_pending.TryGetValue(r.CommandId, out var rendered)) rendered.TrySetResult(r.Ok);
                        // Topshiriq natijasi ko'rsatildi: faqat egasining ulanishi uni o'chiradi.
                        else if (r.Ok && userSid != null) Submissions?.Delivered(userSid, r.CommandId);
                        break;
                    // Oldingi so'rov hub'da tugamaguncha yangi `help` tashlanadi: tugmani bosib turish hub'ni so'rovga ko'mmasin.
                    case HelpMessage h when Interlocked.CompareExchange(ref _helpBusy, 1, 0) == 0:
                        _ = InvokeHelpAsync(h.Action);
                        break;
                    case HelpMessage:
                        break;
                    // Begona (so'ralmagan yoki muddati o'tgan) id e'tiborsiz: kadr baytlari shu yerda tashlanadi.
                    case ThumbnailMessage t:
                        if (_captures.TryGetValue(t.Id, out var frame)) frame.TrySetResult(bytes.Length > 0 ? bytes : null);
                        break;
                    case ThumbnailNoneMessage n:
                        if (_captures.TryGetValue(n.Id, out var none)) none.TrySetResult(null);
                        break;
                    case RecordingStartedMessage started:
                        lock (_recGate)
                            if (_rec is { } current && current.Gen == started.Gen)
                            {
                                current.Running = true;
                                current.Started.TrySetResult();
                            }
                        break;
                    case RecordingSegmentMessage segment:
                        await AcceptSegmentAsync(segment, bytes);
                        break;
                    case RecordingFailedMessage failed:
                        RecordingRun? target;
                        lock (_recGate) target = _rec is { } r && r.Gen == failed.Gen ? r : null;
                        if (target != null) RecordingEnded(target, Recorder.FailureCode(failed.Reason));
                        break;
                    case RecordingStoppedMessage stopped:
                        lock (_recGate) if (_rec is { } done && done.Gen == stopped.Gen) done.Stopped.TrySetResult();
                        break;
                    // Sabab faqat qisqa kod (matn, yo'l yoki token emas); eski id ni `ShowController` o'zi e'tiborsiz qoldiradi.
                    case ShowFailedMessage { Reason: "session" } resume:
                        ShowResume?.Invoke(resume.ShowId);
                        break;
                    case ShowFailedMessage showFailed:
                        ShowLog?.Invoke($"show {showFailed.ShowId:D}: {showFailed.LogText()}");
                        ShowFailed?.Invoke(showFailed.ShowId);
                        break;
                    case SaveReplyMessage saved:
                        lock (_gate) if (_save is { } waiting && waiting.Id == saved.Id) waiting.Reply.TrySetResult(saved);
                        break;
                    case SubmitMessage part:
                        // Egasi noma'lum (SID yo'q) topshiriq qabul qilinmaydi.
                        var accepted = userSid != null && (Submissions?.Accept(userSid, part.Id, part.LessonId, part.Name, part.Size, part.Offset, bytes) ?? false);
                        lock (_gate) _out?.Writer.TryWrite(new SubmitReplyMessage { Id = part.Id, Ok = accepted });
                        break;
                    default:
                        throw new InvalidDataException("hello faqat birinchi xabar bo'lishi mumkin");
                }
            }
        }
        catch (IOException) { }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        finally
        {
            lock (_gate)
            {
                if (_out == outbox) _out = null;
                _statusQueued = false;
                _save?.Reply.TrySetException(new TransientDeliveryException("o'quvchi oynasi uzildi"));
            }
            // Tugamagan topshiriq o'tkazmasi tashlanadi.
            Submissions?.Abandon();
            outbox.Writer.TryComplete();
            await stop.CancelAsync();
            await writer;
            foreach (var pending in _pending.Values) pending.TrySetResult(false);
            foreach (var capture in _captures.Values) capture.TrySetResult(null);
            // UI uzildi: ko'rsatuv oynasi ham yo'q; keyingi heartbeat uni qayta ochadi.
            ViewerLost?.Invoke();
            // UI uzildi: ekran olish ham to'xtagan (UI jarayoni yo'q).
            RecordingRun? lost;
            lock (_recGate) lost = _rec;
            if (lost != null) RecordingEnded(lost, "ui_disconnected");
        }
    }

    // UI dan kelgan kadr: faqat UI turlari, bayt faqat bayt tashiydigan turda (miniatura).
    private static async Task<(PipeMessage Message, byte[] Bytes)> NextAsync(Stream link, CancellationToken ct)
    {
        var frame = await PipeFrame.ReadAsync(link, ct);
        if (!PipeMessages.FromUi(frame.Header)) throw new InvalidDataException($"UI {frame.Header.GetType().Name} yubora olmaydi");
        return frame;
    }

    // Yozib bo'lmasa yoki UI 5 s o'qimasa ulanish uziladi (o'qish ham to'xtaydi).
    private async Task WriteLoopAsync(Stream link, ChannelReader<PipeMessage?> reader, CancellationTokenSource stop)
    {
        try
        {
            await foreach (var queued in reader.ReadAllAsync(stop.Token))
            {
                PipeMessage? message = queued;
                if (message == null)
                    lock (_gate)
                    {
                        _statusQueued = false;
                        message = new StatusMessage { Status = Aged(_status!, _statusAt) };
                    }
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                timeout.CancelAfter(WriteTimeout);
                await PipeFrame.WriteAsync(link, message, message is SaveDataMessage data ? data.Chunk : ReadOnlyMemory<byte>.Empty, timeout.Token);
            }
        }
        catch (Exception) { }
        finally
        {
            await stop.CancelAsync();
        }
    }

    private async Task InvokeHelpAsync(HelpAction action)
    {
        try
        {
            if (Help is { } help) await help(action);
        }
        catch (Exception) { }
        finally
        {
            Volatile.Write(ref _helpBusy, 0);
        }
    }

    public async Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct)
    {
        var rendered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            if (_out == null) return false;
            if (_pending.TryGetValue(commandId, out var older)) older.TrySetResult(false);
            _pending[commandId] = rendered;
            _out.Writer.TryWrite(new ShowMessage { CommandId = commandId, Text = text, TtlMs = (long)ttl.TotalMilliseconds });
        }
        try
        {
            return await rendered.Task.WaitAsync(ct);
        }
        finally
        {
            _pending.TryRemove(KeyValuePair.Create(commandId, rendered));
        }
    }

    // Bloklamaydi: oxirgi holat saqlanadi, navbatda bitta "holatni yubor" belgisi turadi (holatlar birlashadi).
    public void Publish(AgentStatus status)
    {
        lock (_gate)
        {
            _status = status;
            _statusAt = Stopwatch.GetTimestamp();
            _enrollment = null;
            if (_out != null && !_statusQueued) _statusQueued = _out.Writer.TryWrite(null);
        }
    }

    // Agent to'xtadi (eski stek qaytdi, xizmat to'xtaydi): bloklash bo'shatiladi, UI ulangan bo'lsa darhol, qayta ulansa ham.
    // Siyosatdagi oboi holati: o'zgarganda va qayta ulangan UI ga yuboriladi.
    public void Wallpaper(WallpaperState state)
    {
        var message = new WallpaperMessage { Lock = state.Lock, Image = state.Image };
        lock (_gate)
        {
            if (message == _wallpaper) return;
            _wallpaper = message;
            _out?.Writer.TryWrite(message);
        }
    }

    public void Release()
    {
        lock (_gate)
        {
            // Xizmat to'xtayapti yoki eski stek qaytdi: eski oboi holati keyingi UI ga bormaydi.
            _wallpaper = null;
            if (_status is not { } last) return;
            _status = last with { Overlay = last.Overlay with { Locked = false, Message = null }, OverlayRemainingMs = 0 };
            _statusAt = Stopwatch.GetTimestamp();
            if (_out != null && !_statusQueued) _statusQueued = _out.Writer.TryWrite(null);
        }
    }

    // UI ga yoziladigan holat (sinov uchun): ijara qoldig'i saqlangandan beri o'tgan vaqtga kamaygan.
    public AgentStatus? Latest
    {
        get
        {
            lock (_gate) return _status is { } s ? Aged(s, _statusAt) : null;
        }
    }

    private static AgentStatus Aged(AgentStatus status, long at) =>
        status.OverlayRemainingMs <= 0 ? status
        : status with { OverlayRemainingMs = Math.Max(0, status.OverlayRemainingMs - (long)Stopwatch.GetElapsedTime(at).TotalMilliseconds) };

    // Agent ishga tushmadi (null: tushdi, holat keladi). O'zgarsagina UI ga boradi; UI ulanganda oxirgisi yuboriladi.
    public void Enrollment(EnrollmentIssue? issue)
    {
        lock (_gate)
        {
            if (_enrollment == issue) return;
            _enrollment = issue;
            if (issue is { } value) _out?.Writer.TryWrite(new EnrollmentMessage { Issue = value });
        }
    }

    // UI ulanmagan bo'lsa o'tkinchi bildirishnoma tushib qoladi (topshiriq natijalari alohida: `Report`).
    public void Notice(StudentNotice notice)
    {
        lock (_gate) _out?.Writer.TryWrite(new NoticeMessage { Kind = notice.Kind, Name = notice.Name });
    }

    // Natija faqat egasining ulanishiga. Egasi ulanmagan bo'lsa navbatda (diskda) qoladi va u ulanganda yuboriladi.
    public void Report(SubmissionResult result)
    {
        lock (_gate)
            if (_out != null && _user == result.Owner && (result.Id is not { } id || _sent.Add(id)))
                _out.Writer.TryWrite(new NoticeMessage { Kind = result.Kind, Name = result.Name, Id = result.Id });
    }

    // `_gate` ushlab turib navbat chaqirilmaydi (navbat o'z qulfi ostida `Report` qiladi).
    private void SendResults()
    {
        string? user;
        lock (_gate) user = _out == null ? null : _user;
        if (user == null || _submissions is not { } queue) return;
        foreach (var result in queue.Results(user)) Report(result);
    }

    public bool Ready => Connected;

    // Tekshirilgan faylni UI ga beradi: UI o'quvchi huquqi bilan saqlaydi (xizmat o'quvchi papkasiga yozmaydi).
    // UI yo'q, uzildi yoki javob bermadi: vaqtinchalik (natija yozilmaydi, hub qayta beradi).
    public async Task<string> SaveAsync(string name, long size, string sha256, Stream content, CancellationToken ct)
    {
        await _saveTurn.WaitAsync(ct);
        try
        {
            // O'tkazma shu ulanishga bog'liq: oraliqda qayta ulangan UI uni bilmaydi.
            Channel<PipeMessage?>? link;
            lock (_gate) link = _out;
            var id = ++_saveId;
            var reply = await AskAsync(link, id, new SaveMessage { Id = id, Name = name, Size = size, Sha256 = sha256 }, ct);
            for (var left = size; reply.State == SaveState.Next && left > 0;)
            {
                var chunk = new byte[(int)Math.Min(SubmissionQueue.ChunkBytes, left)];
                await content.ReadExactlyAsync(chunk, ct);
                left -= chunk.Length;
                reply = await AskAsync(link, id, new SaveDataMessage { Id = id, Chunk = chunk }, ct);
            }
            return reply.State switch
            {
                SaveState.Saved => reply.Name is { Length: > 0 and <= 200 } saved ? saved : name,
                SaveState.DiskFull => throw LessonFiles.DiskFull(),
                _ => throw new IOException("o'quvchi oynasi faylni saqlay olmadi"),
            };
        }
        finally
        {
            lock (_gate) _save = null;
            _saveTurn.Release();
        }
    }

    private async Task<SaveReplyMessage> AskAsync(Channel<PipeMessage?>? link, long id, PipeMessage message, CancellationToken ct)
    {
        var reply = new TaskCompletionSource<SaveReplyMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            if (link == null || _out != link) throw new TransientDeliveryException("o'quvchi oynasi ulanmagan");
            _save = (id, reply);
            link.Writer.TryWrite(message);
        }
        try { return await reply.Task.WaitAsync(SaveTimeout, ct); }
        catch (TimeoutException e) { throw new TransientDeliveryException("o'quvchi oynasi javob bermadi", e); }
    }
}

// Sessiya quvuri serveri. `\\.\pipe\netschool-student-<sessiya>-<128 bit tasodifiy>`: faqat SYSTEM va sessiya foydalanuvchisi, bitta nusxa
// (FILE_FLAG_FIRST_PIPE_INSTANCE, nMaxInstances=1). GW huquqi FILE_CREATE_PIPE_INSTANCE ni ham beradi, lekin bitta
// nusxali quvurga o'quvchi ikkinchi server qo'sha olmaydi; dastak sessiya tugaguncha qayta ishlatiladi (DisconnectNamedPipe),
// nom bo'shamaydi. Har ulanishda mijoz PID i supervisor ishga tushirgan UI PID i bilan solishtiriladi.
internal sealed partial class StudentPipeServer : IDisposable
{
    private readonly NamedPipeServerStream _pipe;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _loop;
    private int _expectedPid;
    private int _rejected;

    // Bashorat qilib bo'lmaydigan nom: xizmat qayta ishga tushganda yoki token so'rovi yiqilganda o'quvchi jarayoni nomni
    // oldindan egallab, UI ochilishini jim to'sib qo'ya olmaydi. Nom UI ga buyruq qatorida beriladi.
    public static string NewName(uint session) => $"netschool-student-{session}-{RandomNumberGenerator.GetHexString(32, lowercase: true)}";

    public string Name { get; }

    // GR/GW: o'qish, yozish (va FILE_CREATE_PIPE_INSTANCE, lekin nusxa bitta). Boshqa foydalanuvchilar umuman kira olmaydi.
    public static string Sddl(string userSid) => $"D:P(A;;GA;;;SY)(A;;GRGW;;;{ProcessSecurity.CheckSid(userSid)})";

    private StudentPipeServer(string name, SafePipeHandle handle, string userSid, PipeStudentUi ui)
    {
        Name = name;
        _pipe = new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, handle);
        _loop = Task.Run(() => ServeAsync(userSid, ui));
    }

    // 0: hech kim kutilmaydi (UI ishlamayapti).
    public int ExpectedPid
    {
        get => Volatile.Read(ref _expectedPid);
        set => Volatile.Write(ref _expectedPid, value);
    }

    public int Rejected => Volatile.Read(ref _rejected);

    // Nom band bo'lsa (o'quvchi jarayoni oldin yaratgan) Win32Exception: xizmat soxta quvurga ishonmaydi.
    [SupportedOSPlatform("windows")]
    public static StudentPipeServer Listen(uint session, string userSid, PipeStudentUi ui) => Listen(NewName(session), userSid, ui);

    [SupportedOSPlatform("windows")]
    internal static StudentPipeServer Listen(string name, string userSid, PipeStudentUi ui) =>
        new(name, CreateInstance(name, userSid, first: true), userSid, ui);

    [SupportedOSPlatform("windows")]
    // `maxInstances` faqat sinov uchun (o'quvchi yaratgan cheksiz nusxali soxta quvur); xizmat doim bitta nusxa ochadi.
    internal static SafePipeHandle CreateInstance(string name, string userSid, bool first, uint maxInstances = 1) =>
        CreateRaw(name, Sddl(userSid), first, maxInstances);

    // Guard quvuri ham shu yerdan: mahalliy, overlapped, berilgan DACL bilan.
    [SupportedOSPlatform("windows")]
    internal static unsafe SafePipeHandle CreateRaw(string name, string sddl, bool first, uint maxInstances)
    {
        const uint duplex = 0x3, overlapped = 0x4000_0000, firstInstance = 0x0008_0000, rejectRemote = 0x8;
        using var sd = ProcessSecurity.Descriptor(sddl);
        var sa = new SecurityAttributes { Length = sizeof(SecurityAttributes), Descriptor = sd.DangerousGetHandle() };
        var handle = CreateNamedPipeW(@"\\.\pipe\" + name, duplex | overlapped | (first ? firstInstance : 0), rejectRemote, maxInstances, 64 * 1024, 64 * 1024, 0, &sa);
        if (handle == -1) throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{name} yaratilmadi");
        return new SafePipeHandle(handle, ownsHandle: true);
    }

    private async Task ServeAsync(string userSid, PipeStudentUi ui)
    {
        var ct = _stop.Token;
        while (!ct.IsCancellationRequested)
        {
            var connected = false;
            try
            {
                await _pipe.WaitForConnectionAsync(ct);
                connected = true;
                // Maslahat emas, asosiy to'siq: DACL o'quvchining har jarayoniga ruxsat beradi, PID esa faqat UI niki.
                if (GetNamedPipeClientProcessId(_pipe.SafePipeHandle, out var pid) && pid != 0 && pid == ExpectedPid)
                    await ui.RunAsync(_pipe, ct, userSid);
                else
                    Interlocked.Increment(ref _rejected);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                // Buzilgan kadr, uzilish yoki ulanib-uzilgan mijoz: nusxa qayta tayyorlanadi.
                if (!connected) await Task.Delay(50, CancellationToken.None);
            }
            try
            {
                if (connected) _pipe.Disconnect();
                else DisconnectNamedPipe(_pipe.SafePipeHandle);
            }
            catch (Exception) { }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        try { _loop.Wait(TimeSpan.FromSeconds(2)); }
        catch (AggregateException) { }
        _pipe.Dispose();
        _stop.Dispose();
    }

    private struct SecurityAttributes
    {
        public int Length;
        public nint Descriptor;
        public int Inherit;
    }

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static unsafe partial nint CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBuffer, uint inBuffer,
        uint timeout, SecurityAttributes* security);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out int processId);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DisconnectNamedPipe(SafePipeHandle pipe);
}
