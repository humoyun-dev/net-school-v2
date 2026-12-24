using NetSchool.Device;

// `recording.test.ts` (ScreenRecorder qismi): ruxsat, qayta urinish va to'xtatish qoidalari. Sink soxta.
internal sealed class FakeSink : IRecordingSink
{
    private readonly Lock _gate = new();
    private readonly List<string> _events = [];
    private Action<string> _failed = _ => { };
    private TaskCompletionSource? _startGate;

    public List<string> Events { get { lock (_gate) return [.. _events]; } }
    public List<int> Renews { get { lock (_gate) return [.. _renews]; } }
    private readonly List<int> _renews = [];
    public long? RenewedClock { get; private set; }
    public void Renew(int leaseMs, long? hubClock) { lock (_gate) { _renews.Add(leaseMs); RenewedClock = hubClock; } }
    public Func<RecordingStart, Exception?> StartResult { get; set; } = _ => null;
    public int Starts => Events.Count(e => e.StartsWith("start", StringComparison.Ordinal));
    public int Stops => Events.Count(e => e == "stop");
    public RecordingStart? Last { get; private set; }

    // start() shu belgi o'rnatilguncha kutadi.
    public TaskCompletionSource HoldStart() => _startGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public void Fail(string reason) => _failed(reason);

    public async Task StartAsync(RecordingStart start, CancellationToken ct)
    {
        lock (_gate)
        {
            _events.Add($"start {(start.LessonId is { } id ? id.ToString()[..4] : "exam")}");
            Last = start;
        }
        if (_startGate is { } gate) await gate.Task.WaitAsync(ct);
        if (StartResult(start) is { } error) throw error;
    }

    public void OnFailed(Action<string> callback) => _failed = callback;

    // Berilsa stop() shu belgi o'rnatilguncha tugamaydi.
    public TaskCompletionSource? StopHold { get; set; }

    public Task StopAsync()
    {
        lock (_gate) _events.Add("stop");
        return StopHold?.Task ?? Task.CompletedTask;
    }
}

internal static class RecorderChecks
{
    private static RecordingStart Start(Guid lesson) => new(lesson, 60, 2, 1920, 600, 19_000);

    public static async Task RunAsync()
    {
        await Basics();
        await Failures();
        Codes();
    }

    private static async Task Basics()
    {
        var sink = new FakeSink();
        var recorder = new Recorder(sink);
        Check.Eq(recorder.State, RecorderState.Off, "yozuvchi dastlab o'chiq");
        await recorder.StopAsync();
        Check.Eq(sink.Events.Count, 0, "o'chiq holatda stop sinkka tegmaydi");

        await recorder.StartAsync(Start(Checks.Lesson));
        Check.True(recorder.State == RecorderState.On && sink.Last?.LessonId == Checks.Lesson && sink.Last?.LeaseMs == 19_000, "start darsni sinkka beradi, holat on");
        await recorder.StartAsync(Start(Checks.Lesson));
        Check.Eq(sink.Starts, 1, "ishlab turgan yozuvda start takrorlanmaydi");
        await recorder.StartAsync(Start(Checks.Lesson) with { LeaseMs = 12_000 });
        Check.True(sink.Starts == 1 && sink.Renews.SequenceEqual([19_000, 12_000]), "ishlab turgan yozuvda har heartbeat ruxsatni sinkka yangilaydi (UI muddati uzayadi)");
        await recorder.StopAsync();
        Check.True(recorder.State == RecorderState.Off && sink.Stops == 1, "stop faqat sinkni to'xtatadi");
        await recorder.StartAsync(Start(Checks.Lesson));
        Check.Eq(sink.Starts, 2, "stopdan keyin qayta ishga tushadi");

        var renewed = sink.Renews.Count;
        await recorder.StartAsync(Start(Checks.OtherLesson));
        Check.Eq(sink.Renews.Count, renewed, "dars almashganda yangilash emas, qayta ishga tushirish");
        Check.True(sink.Events.TakeLast(2).SequenceEqual(["stop", "start 1c2d"]) && recorder.State == RecorderState.On, "dars almashsa sink yangi dars bilan qayta ishga tushadi");
        await recorder.StopAsync();

        // Almashtirish paytida tashqi stop: olish yoqilmaydi.
        var gated = new FakeSink();
        var racing = new Recorder(gated);
        await racing.StartAsync(Start(Checks.Lesson));
        var starts = gated.Starts;
        gated.StopHold = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var restart = racing.StartAsync(Start(Checks.OtherLesson));
        await racing.StopAsync();
        gated.StopHold.SetResult();
        await restart;
        Check.True(racing.State == RecorderState.Off && gated.Starts == starts, "almashtirish paytida stop: yozuv boshlanmaydi");

        // start kutilayotganda stop: sink to'xtatiladi, holat off.
        var pending = new FakeSink();
        var hold = pending.HoldStart();
        var waiting = new Recorder(pending);
        var started = waiting.StartAsync(Start(Checks.Lesson));
        await Checks.Eventually(() => pending.Starts == 1, "start sinkka yetdi");
        await waiting.StopAsync();
        Check.True(await Task.WhenAny(started, Task.Delay(1_000)) == started, "stop kutilayotgan start'ni bekor qiladi (sink uni kutib osilib qolmaydi)");
        hold.SetResult();
        await started;
        Check.True(waiting.State == RecorderState.Off && pending.Stops >= 1, "start kutilayotganda stop: holat off, sink to'xtatilgan");
    }

    private static async Task Failures()
    {
        var clock = new FakeClock();
        var sink = new FakeSink { StartResult = _ => new InvalidOperationException("gdi_failed") };
        var recorder = new Recorder(sink, clock, TimeSpan.FromSeconds(30));
        await recorder.StartAsync(Start(Checks.Lesson));
        Check.True(recorder.State == RecorderState.Unsupported && recorder.Failure == "gdi_failed" && sink.Stops == 1, "olish xatosi: unsupported, sabab kodi, yarim sink to'xtatildi");
        await recorder.StartAsync(Start(Checks.Lesson));
        Check.Eq(sink.Starts, 1, "30 s o'tmaguncha shu darsda qayta urinilmaydi");
        clock.Advance(29_000);
        await recorder.StartAsync(Start(Checks.Lesson));
        Check.Eq(sink.Starts, 1, "29 s: hali erta");
        clock.Advance(1_000);
        sink.StartResult = _ => null;
        var hold = sink.HoldStart();
        var retry = recorder.StartAsync(Start(Checks.Lesson));
        Check.Eq(recorder.State, RecorderState.Unsupported, "qayta urinish ketayotganda holat unsupported qoladi");
        hold.SetResult();
        await retry;
        Check.True(recorder.State == RecorderState.On && sink.Starts == 2 && recorder.Failure == null, "30 s dan keyin shu darsda qayta urinish yozuvni tiklaydi");
        await recorder.StopAsync();

        // Yangi darsda avvalgi darsning xatosi qolmaydi.
        sink.StartResult = _ => new InvalidOperationException("x");
        await recorder.StartAsync(Start(Checks.Lesson));
        sink.StartResult = _ => null;
        await recorder.StartAsync(Start(Checks.OtherLesson));
        Check.True(recorder.State == RecorderState.On, "yangi dars avvalgi xatoni kutmaydi");
        await recorder.StopAsync();

        // Yozish paytida olish uzildi (Win+L): unsupported, retry'dan keyin shu darsda tiklanadi.
        var live = new FakeSink();
        var resumed = new Recorder(live, clock, TimeSpan.FromSeconds(30));
        await resumed.StartAsync(Start(Checks.Lesson));
        live.Fail("indicator_hidden");
        await Checks.Eventually(() => resumed.State == RecorderState.Unsupported, "olish uzildi: unsupported");
        Check.True(resumed.Failure == "indicator_hidden" && live.Stops == 1, "uzilish sababi saqlandi, sink to'xtatildi");
        clock.Advance(30_000);
        await resumed.StartAsync(Start(Checks.Lesson));
        Check.True(resumed.State == RecorderState.On && live.Starts == 2, "retry'dan keyin shu darsda tiklandi");
        await resumed.StopAsync();
        Check.Eq(resumed.Failure, null, "stop xato kodini tozalaydi");
        live.Fail("late");
        await Task.Delay(30);
        Check.Eq(resumed.State, RecorderState.Off, "to'xtatilgandan keyingi uzilish xabari e'tiborsiz");
    }

    private static void Codes()
    {
        Check.Eq(Recorder.FailureCode("gum_NotAllowedError"), "gum_NotAllowedError", "xavfsiz kod saqlanadi");
        Check.Eq(Recorder.FailureCode("C:\\Users\\a\\secret.mp4"), "error", "yo'l kod bo'lmaydi");
        Check.Eq(Recorder.FailureCode(new string('a', 41)), "error", "uzun kod rad etiladi");
        Check.Eq(Recorder.FailureCode(null), "error", "null -> error");
    }
}
