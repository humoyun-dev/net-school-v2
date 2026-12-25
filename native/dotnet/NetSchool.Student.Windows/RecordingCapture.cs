using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.Versioning;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

internal enum GrabResult { Frame, Blank, SecureDesktop, Failed }

internal delegate void FrameUse(ReadOnlySpan<byte> bgra, int stride);

// Profil o'lchamidagi BGRA kadr. `Blank`: qora kadr (yozilmaydi), `SecureDesktop`: UAC/Win+L (olish to'xtaydi, xizmat keyin qayta urinadi).
internal interface IFrameGrabber : IDisposable
{
    GrabResult Grab(FrameUse use);
}

// B02 H.264 kodlovchisi (MTA ishchi oqimida yaratiladi, ishlatiladi va yopiladi).
internal interface IVideoEncoder : IDisposable
{
    void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit);
    void Drain(Action<byte[]> emit);
    // Keyingi ruxsatli kadrni tayanch (IDR) qilishni so'raydi (yozuvda kerak emas; taqdimot kech ulangan tomoshabin uchun ishlatadi).
    bool TryRequestKeyFrame() => false;
}

// ServiceLink'ning yozuv qismi: xizmatdan kelgan buyruqlar UI oqimida chaqiriladi.
internal interface IRecordingHost
{
    void Start(RecordingStartMessage message);
    void Stop(long gen);
    // Xizmat ruxsatni yangiladi: muddat shu paytdan `leaseMs` ga suriladi.
    void Renew(long gen, int leaseMs);
    // Quvur uzildi yoki UI yopilmoqda: hech narsa yuborilmaydi, kadr olish va ko'rsatkich darhol to'xtaydi.
    void Abort();
}

internal sealed record RecordingPorts(
    Func<IRecordingIndicator> Indicator,
    Func<RecordingProfile, IFrameGrabber> Grabber,
    Func<RecordingProfile, IVideoEncoder> Encoder,
    // Xizmatga yuboradi (bayt bilan yoki baytsiz); false: yetmadi. Kadr olish ipidan chaqiriladi.
    Func<PipeMessage, byte[]?, Task<bool>> Send,
    Func<int> ScreenWidth);

// Ekran yozuvi UI tomoni (ADR 0030): xizmatning `recording` buyrug'idan keyin ko'rsatkich chiziladi va chizilgani tasdiqlanadi, SHUNDAN keyingina
// `recordingStarted` yuboriladi va kadr olinadi. Har kadrdan oldin ko'rsatkich ko'rinayotgani, kirish ish stoli `Default` ekani va ruxsat muddati
// tekshiriladi; biri buzilsa olish darhol to'xtaydi, shu paytgacha olingan (ko'rsatkich ostida) kadrlar bo'lakka yopiladi. Kodlash va MP4 xotirada,
// diskka yozilmaydi: bo'lak quvur orqali xizmatga ketadi (xizmat spool'ga yozadi). Faqat ekran: kamera va mikrofon yo'q.
internal sealed class RecordingCapture(RecordingPorts ports, Action<string>? log = null) : IRecordingHost
{
    private readonly Lock _gate = new();
    private Run? _run;

    // Sinov uchun: kadrlar orasidagi kutish va to'xtatish tekshiruvi shu taymerda.
    internal static readonly TimeSpan SendTimeout = TimeSpan.FromSeconds(5);

    private sealed class Run(RecordingStartMessage message)
    {
        public RecordingStartMessage Message { get; } = message;
        public CancellationTokenSource Cancel { get; } = new();
        public ManualResetEventSlim Signal { get; } = new(false);
        public volatile bool StopRequested, Dead;
        // Ruxsat muddati: `Clock` buyruq kelgan paytdan boshlanadi, `DeadlineMs` har yangilanishda suriladi (xizmat o'lsa muddat tugab, UI to'xtaydi).
        public System.Diagnostics.Stopwatch Clock { get; } = System.Diagnostics.Stopwatch.StartNew();
        public long DeadlineMs = message.LeaseMs;
        public IRecordingIndicator? Indicator { get; set; }

        // Tinchlantirmasdan o'ldirish (quvur uzildi, yangi sessiya): hech narsa yuborilmaydi.
        public void Kill()
        {
            Dead = true;
            Signal.Set();
            Cancel.Cancel();
            Indicator?.Close();
        }
    }

    private sealed class Segment(IVideoEncoder encoder, Mp4SegmentWriter writer, long startedWall, long startedMono)
    {
        public IVideoEncoder Encoder { get; } = encoder;
        public Mp4SegmentWriter Writer { get; } = writer;
        public long StartedWall { get; } = startedWall;
        public long StartedMono { get; } = startedMono;
        // Kodlovchi kadrlarni kechiktirishi mumkin: har chiqqan AU eng eski olish vaqtini oladi (tartib saqlanadi).
        public Queue<long> Pending { get; } = new();
        public long LastAt { get; set; } = -1;
    }

    public void Start(RecordingStartMessage message)
    {
        var run = new Run(message);
        Run? old;
        lock (_gate)
        {
            old = _run;
            _run = run;
        }
        old?.Kill();
        _ = LaunchAsync(run);
    }

    public void Stop(long gen)
    {
        Run? run;
        lock (_gate) run = _run is { } r && r.Message.Gen == gen ? r : null;
        if (run == null) return;
        run.StopRequested = true;
        run.Signal.Set();
        run.Cancel.Cancel();
    }

    public void Renew(long gen, int leaseMs)
    {
        Run? run;
        lock (_gate) run = _run is { } r && r.Message.Gen == gen ? r : null;
        if (run != null && !run.Dead && leaseMs > 0) Interlocked.Exchange(ref run.DeadlineMs, run.Clock.ElapsedMilliseconds + leaseMs);
    }

    public void Abort()
    {
        Run? run;
        lock (_gate)
        {
            run = _run;
            _run = null;
        }
        run?.Kill();
    }

    // Ko'rsatkich chiziladi va tasdiqlanadi; shundan keyingina `recordingStarted` va kadr olish.
    private async Task LaunchAsync(Run run)
    {
        try
        {
            var indicator = run.Indicator = ports.Indicator();
            var shown = await indicator.ShowAsync(run.Cancel.Token);
            if (run.Dead)
            {
                indicator.Close();
                return;
            }
            if (!shown || run.StopRequested)
            {
                indicator.Close();
                await Report(run, run.StopRequested ? null : "indicator_not_shown");
                return;
            }
            if (!await ports.Send(new RecordingStartedMessage { Gen = run.Message.Gen }, null))
            {
                indicator.Close();
                return;
            }
            var thread = new Thread(() => Capture(run)) { IsBackground = true, Name = "netschool-recording" };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }
        catch (Exception e)
        {
            log?.Invoke($"recording: start failed ({e.GetType().Name})");
            run.Indicator?.Close();
            if (!run.Dead) await Report(run, "start_failed");
        }
    }

    // `reason == null`: to'xtatildi (`recordingStopped`), aks holda uzildi (`recordingFailed`).
    private async Task Report(Run run, string? reason)
    {
        if (run.Dead) return;
        lock (_gate)
            if (ReferenceEquals(_run, run)) _run = null;
        PipeMessage message = reason == null
            ? new RecordingStoppedMessage { Gen = run.Message.Gen }
            : new RecordingFailedMessage { Gen = run.Message.Gen, Reason = Recorder.FailureCode(reason) };
        try { await ports.Send(message, null).WaitAsync(SendTimeout); }
        catch (Exception) { }
    }

    private void Capture(Run run)
    {
        var message = run.Message;
        string? failure = null;
        Segment? segment = null;
        IFrameGrabber? grabber = null;
        var clock = Stopwatch.StartNew();
        var monoOf = () => clock.ElapsedMilliseconds;
        // Istisno sababi hubga capability `reason` ida boradi: kodlovchi xatosi (MFT yo'q) va olish xatosi ajratiladi.
        var stage = "capture_error";
        try
        {
            var profile = RecordingProfile.Choose(message.MaxWidth, ports.ScreenWidth());
            grabber = ports.Grabber(profile);
            var interval = 1000 / Math.Clamp(message.Fps, 1, 10);
            long next = 0;
            // Oldingi bo'lak yopilgan on: yangisi shundan boshlanadi (yopish va kodlovchini ochish 0,1-0,2 s oladi).
            (long Wall, long Mono)? closed = null;
            while (true)
            {
                var wait = next - monoOf();
                if (wait > 0) run.Signal.Wait((int)wait);
                if (run.StopRequested || run.Dead) break;
                if (run.Clock.ElapsedMilliseconds >= Interlocked.Read(ref run.DeadlineMs)) { failure = "lease_expired"; break; }
                // Har kadrdan oldin: ko'rsatkich ko'rinmasa olish yo'q.
                if (!run.Indicator!.IsShownNow())
                {
                    failure = "indicator_hidden";
                    log?.Invoke($"recording: indicator not shown ({run.Indicator.LastReason})");
                    break;
                }
                // Keyingi kadr olinishidan oldin yopiladi, oxirgi kadrdan keyin darhol emas: aks holda har bo'lakda bir kadr oralig'i (2 fps da
                // 0,5 s) hech qaysi bo'lakka kirmay, yaxlit video haqiqiy vaqtdan ~5% qisqa chiqardi.
                if (segment != null && (monoOf() - segment.StartedMono >= message.SegmentSeconds * 1000L || segment.Writer.Bytes >= RecordingLimits.RotateBytes))
                {
                    var finished = segment;
                    segment = null;
                    stage = "encoder_failed";
                    closed = (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), monoOf());
                    if (!Flush(run, finished, closed.Value.Mono)) { failure = "pipe_closed"; break; }
                    stage = "capture_error";
                }
                var result = grabber.Grab((bgra, stride) =>
                {
                    stage = "encoder_failed";
                    if (segment == null)
                    {
                        var now = (Wall: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), Mono: monoOf());
                        if (closed is { } last) now = last;
                        segment = NewSegment(profile, now.Wall, now.Mono);
                    }
                    var at = segment.LastAt < 0 ? 0 : Math.Max(monoOf() - segment.StartedMono, segment.LastAt + 1);
                    segment.LastAt = at;
                    segment.Pending.Enqueue(at);
                    var current = segment;
                    current.Encoder.Encode(bgra, stride, unit => current.Writer.Add(unit, current.Pending.Dequeue()));
                    stage = "capture_error";
                });
                // Bo'laklar orasidagi qora vaqt yozilmagan: keyingi bo'lakka qo'shilmaydi.
                if (result == GrabResult.Blank) closed = null;
                if (result == GrabResult.SecureDesktop) { failure = "desktop_secure"; break; }
                if (result == GrabResult.Failed) { failure = "capture_failed"; break; }
                next += interval;
                if (next < monoOf() - interval) next = monoOf();
            }
        }
        catch (Exception e)
        {
            log?.Invoke($"recording: capture stopped ({e.GetType().Name})");
            failure = stage;
        }
        log?.Invoke($"recording: capture ended ({failure ?? "stop"})");
        try
        {
            // Ko'rsatkich ostida olingan oxirgi bo'lak: to'xtatilganda ham, ko'rsatkich yo'qolganda ham yuboriladi (quvur uzilgan bo'lsa tashlanadi).
            if (segment != null && !run.Dead && failure != "pipe_closed" && !Flush(run, segment, monoOf())) failure = "pipe_closed";
        }
        catch (Exception e)
        {
            log?.Invoke($"recording: last segment dropped ({e.GetType().Name})");
        }
        finally
        {
            segment?.Encoder.Dispose();
            grabber?.Dispose();
        }
        run.Indicator?.Close();
        if (!run.Dead) Report(run, failure).GetAwaiter().GetResult();
        run.Signal.Dispose();
    }

    private Segment NewSegment(RecordingProfile profile, long wall, long mono) =>
        new(ports.Encoder(profile), new Mp4SegmentWriter(profile.Width, profile.Height), wall, mono);

    // Bo'lakni yopadi (kodlovchida qolgan kadrlar chiqariladi, MP4 yig'iladi) va quvurga beradi. false: yuborib bo'lmadi.
    private bool Flush(Run run, Segment segment, long mono)
    {
        try
        {
            segment.Encoder.Drain(unit => segment.Writer.Add(unit, segment.Pending.Dequeue()));
            if (segment.Writer.Samples == 0) return true;
            var end = Math.Max(mono - segment.StartedMono, segment.LastAt + 1);
            var bytes = segment.Writer.Finish(end);
            if (bytes.Length > RecordingLimits.MaxSegmentBytes)
            {
                log?.Invoke("recording: segment dropped (too large)");
                return true;
            }
            var sent = ports.Send(new RecordingSegmentMessage { Gen = run.Message.Gen, StartedAt = segment.StartedWall, DurationMs = end }, bytes);
            return sent.WaitAsync(SendTimeout).GetAwaiter().GetResult();
        }
        catch (TimeoutException)
        {
            return false;
        }
        finally
        {
            segment.Encoder.Dispose();
        }
    }
}
