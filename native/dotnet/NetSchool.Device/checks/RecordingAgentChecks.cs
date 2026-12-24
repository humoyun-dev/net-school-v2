using NetSchool.Device;

// Agent va ekran yozuvi (`agent.ts` yozuv qismi): `?recording=visible-lesson`, faqat `recordingLease` + `lessonId` bilan boshlash,
// to'xtash vaqti `min(expiresAt - hozir, leaseMs - o'tgan) - 500 ms`, poll/capability/heartbeat xatosida darhol to'xtash.
internal static class RecordingAgentChecks
{
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // `lease`: (muddat ms hozirdan, leaseMs). null: `recordingLease` yo'q.
    private static string Lesson(Guid id, (long ExpiresInMs, int LeaseMs)? lease)
    {
        var json = HubSim.LessonJson(false, null).Replace(Checks.Lesson.ToString(), id.ToString(), StringComparison.Ordinal);
        if (lease is not { } l) return json;
        return json.Replace("\"helpRequest\"", $$"""
            "recordingLease":{{LeaseJson(l.ExpiresInMs, l.LeaseMs)}},"helpRequest"
            """.Trim(), StringComparison.Ordinal);
    }

    private static string LeaseJson(long expiresInMs, int leaseMs)
    {
        var expires = DateTimeOffset.FromUnixTimeMilliseconds(Now + expiresInMs).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
        return $$"""{"segmentSeconds":60,"fps":2,"maxWidth":1920,"bitrateKbps":600,"expiresAt":"{{expires}}","leaseMs":{{leaseMs}}}""";
    }

    // Top-level (darssiz imtihon) `recordingLease` ni heartbeat ildiziga qo'shadi (oxirgi `}` o'rniga).
    private static string WithExamLease(string root, long expiresInMs, int leaseMs, long exam = 1_790_000_000_000) =>
        root[..^1] + ",\"recordingLease\":" + LeaseJson(expiresInMs, leaseMs)[..^1] + $",\"startedAt\":\"{DateTimeOffset.FromUnixTimeMilliseconds(exam):yyyy-MM-ddTHH:mm:ss.fffZ}\"" + "}}";

    public static async Task RunAsync()
    {
        await Start();
        await Expiry();
        await Interruptions();
        await Reporting();
        await Exam();
        await UiConnects();
    }

    // Darssiz (imtihon) yozuvi top-level `recordingLease` dan boshlanadi; dars ijarasi undan ustun.
    private static async Task Exam()
    {
        // Imtihon ijarasi, dars yo'q: yozuv lessonId'siz boshlanadi (declare `captureMode: exam`).
        var sink = new FakeSink();
        await using var rig = AgentRig.Create(recorder: new Recorder(sink));
        rig.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(HubSim.NoLesson, 19_000, 19_000));
        rig.Agent.Start();
        await Checks.Eventually(() => sink.Starts == 1, "imtihon ijarasi: darssiz yozuv boshlandi");
        Check.True(sink.Last is { LessonId: null, SegmentSeconds: 60, Fps: 2, MaxWidth: 1920, BitrateKbps: 600 } && sink.Events[0] == "start exam", "imtihon yozuvi: RecordingStart lessonId'siz (captureMode exam)");
        await Checks.Eventually(() => rig.Ui.Statuses.LastOrDefault()?.Recording == "on", "imtihon: holat on");
        await Checks.Eventually(() => sink.Renews.Count >= 2, "imtihon: har heartbeat ruxsatni yangilaydi");
        Check.Eq(sink.Starts, 1, "ishlab turgan imtihon yozuvi qayta boshlanmaydi");

        // To'xtatilib, darhol yangi imtihon boshlandi: bo'laklar aralashmasin, yozuv yangi imtihon bilan qayta boshlanadi.
        Check.Eq(sink.Last!.ExamAt, 1_790_000_000_000L, "imtihon boshlangan payt hubdan");
        rig.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(HubSim.NoLesson, 19_000, 19_000, 1_790_000_060_000));
        await Checks.Eventually(() => sink.Starts == 2 && sink.Last?.ExamAt == 1_790_000_060_000, "yangi imtihon: yozuv qayta boshlandi");

        // Dars ijarasi imtihon ijarasidan ustun: ikkalasi kelsa yozuv dars bilan (lessonId bor).
        var both = new FakeSink();
        await using var pref = AgentRig.Create(recorder: new Recorder(both));
        pref.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(Lesson(Checks.Lesson, (19_000, 19_000)), 19_000, 19_000));
        pref.Agent.Start();
        await Checks.Eventually(() => both.Starts == 1, "ikkala ijara: yozuv boshlandi");
        Check.True(both.Last?.LessonId == Checks.Lesson, "dars ijarasi imtihon ijarasidan ustun (lessonId dars)");

        // Dars bor, lekin dars ijarasi yo'q + top-level imtihon ijarasi: imtihon rejimi (lessonId yo'q).
        var mixed = new FakeSink();
        await using var m = AgentRig.Create(recorder: new Recorder(mixed));
        m.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(Lesson(Checks.Lesson, null), 19_000, 19_000));
        m.Agent.Start();
        await Checks.Eventually(() => mixed.Starts == 1, "dars ijarasiz + imtihon ijarasi: yozuv boshlandi");
        Check.True(mixed.Last?.LessonId == null && mixed.Events[0] == "start exam", "dars ijarasiz: imtihon ijarasi bilan lessonId'siz yoziladi");

        // Ikkala ijara ham yo'q (dars bor): yozuv boshlanmaydi.
        var neither = new FakeSink();
        await using var n = AgentRig.Create(recorder: new Recorder(neither));
        n.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, null));
        n.Agent.Start();
        await Checks.Eventually(() => n.Last == HubState.Online, "ijarasiz dars: online");
        await Task.Delay(200);
        Check.Eq(neither.Starts, 0, "dars/imtihon ijarasi yo'q: yozuv boshlanmaydi");
    }

    // Kompyuter yondi, hub ruxsat beryapti, lekin o'quvchi hali kirmagan (UI yo'q): UI ulangan zahoti yozuv boshlanadi, 30 s lik qayta
    // urinishni kutmaydi. Ruxsat bo'lmasa yoki tugagan bo'lsa ulanish yozuvni boshlamaydi.
    private static async Task UiConnects()
    {
        var sink = new FakeSink();
        var ready = false;
        sink.StartResult = _ => ready ? null : new InvalidOperationException("ui_unavailable");
        var recorder = new Recorder(sink);
        await using var rig = AgentRig.Create(recorder: recorder);
        rig.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(HubSim.NoLesson, 19_000, 19_000));
        rig.Agent.ResumeRecording();
        rig.Agent.Start();
        await Checks.Eventually(() => recorder.Failure == "ui_unavailable", "UI yo'q: start yiqildi");
        var beats = rig.Sim.HeartbeatPaths.Count;
        await Checks.Eventually(() => rig.Sim.HeartbeatPaths.Count >= beats + 3, "UI yo'q: heartbeat davom etmoqda");
        Check.Eq(sink.Starts, 1, "UI yo'q: har heartbeat'da qayta urinilmaydi (va ruxsatdan oldingi ulanish hech narsa boshlamadi)");
        ready = true;
        rig.Agent.ResumeRecording();
        await Checks.Eventually(() => recorder.State == RecorderState.On, "UI ulandi: yozuv 30 s ni kutmay boshlandi", 3_000);
        Check.True(sink.Starts == 2 && sink.Last is { LessonId: null, LeaseMs: > 15_000 and <= 19_000 }, "yo'riqnoma va qolgan ruxsat muddati oxirgi heartbeat'dan");
        rig.Agent.ResumeRecording();
        await Task.Delay(100);
        Check.Eq(sink.Starts, 2, "ishlab turgan yozuvni takroriy ulanish xabari qayta boshlamaydi");

        // Ruxsat 1500 ms, hub boshqa yangilamaydi: tugagach UI ulansa ham yozuv boshlanmaydi.
        var late = new FakeSink { StartResult = _ => new InvalidOperationException("ui_unavailable") };
        await using var expired = AgentRig.Create(new AgentOptions { Heartbeat = TimeSpan.FromSeconds(30), PollWaitSeconds = 1, CapabilityCheck = TimeSpan.FromSeconds(30) }, recorder: new Recorder(late));
        expired.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(HubSim.NoLesson, 1_500, 1_500));
        expired.Agent.Start();
        await Checks.Eventually(() => late.Starts == 1, "qisqa ruxsat: start urinildi");
        await Task.Delay(1_600);
        expired.Agent.ResumeRecording();
        await Task.Delay(150);
        Check.Eq(late.Starts, 1, "ruxsat tugagan: UI ulanishi yozuvni boshlamaydi");
    }

    private static async Task Start()
    {
        var sink = new FakeSink();
        var recorder = new Recorder(sink);
        await using var rig = AgentRig.Create(recorder: recorder);
        rig.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000)));
        rig.Agent.Start();
        await Checks.Eventually(() => sink.Starts == 1, "recordingLease + lessonId: yozuv boshlandi");
        Check.True(rig.Sim.HeartbeatPaths.All(p => p == "/api/v1/device/heartbeat?recording=visible-lesson"), "yozuvchi bor: heartbeat ?recording=visible-lesson bilan");
        Check.True(sink.Last is { SegmentSeconds: 60, Fps: 2, MaxWidth: 1920, BitrateKbps: 600 } start && start.LessonId == Checks.Lesson && start.LeaseMs is > 15_000 and <= 19_000, "yo'riqnoma maydonlari va qolgan ruxsat muddati sinkka berildi");
        await Checks.Eventually(() => rig.Ui.Statuses.LastOrDefault()?.Recording == "on", "holat: recording on");
        await Checks.Eventually(() => sink.Renews.Count >= 3, "har heartbeat ruxsatni sinkka yetkazadi (UI muddati yangilanadi)");
        Check.True(sink.Renews.All(ms => ms is > 15_000 and <= 19_000), "yangilangan muddat hub ruxsatidan (<= 20 s)");
        Check.True(sink.RenewedClock is not null, "hub soati ham har heartbeat'da yangilanadi");
        Check.Eq(sink.Starts, 1, "ishlab turgan yozuv har heartbeat'da qayta boshlanmaydi");

        // Ruxsat yo'q: dars bor, lease yo'q. Yozuv boshlanmaydi (yozuv faqat ruxsatli darsda).
        var denied = new FakeSink();
        await using var none = AgentRig.Create(recorder: new Recorder(denied));
        none.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, null));
        none.Agent.Start();
        await Checks.Eventually(() => none.Last == HubState.Online, "ruxsatsiz dars: online");
        await Task.Delay(250);
        Check.True(denied.Starts == 0 && none.Ui.Statuses.Last().Recording == "off", "lease yo'q: yozuv boshlanmaydi, holat off");

        // Lease bor, lekin dars yo'q (null): boshlanmaydi.
        var noLesson = new FakeSink();
        await using var idle = AgentRig.Create(recorder: new Recorder(noLesson));
        idle.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        idle.Agent.Start();
        await Checks.Eventually(() => idle.Last == HubState.Online, "darssiz: online");
        await Task.Delay(150);
        Check.Eq(noLesson.Starts, 0, "dars yo'q: yozuv boshlanmaydi");

        // Yozuvchisiz agent: oddiy heartbeat yo'li, capability'da yozuv kaliti yo'q.
        await using var plain = AgentRig.Create();
        plain.Agent.Start();
        await Checks.Eventually(() => plain.Last == HubState.Online && plain.Sim.Capabilities.Count > 0, "yozuvchisiz: online");
        Check.True(plain.Sim.HeartbeatPaths.All(p => p == "/api/v1/device/heartbeat") && !plain.Sim.Capabilities[0].Contains("classroom.recording", StringComparison.Ordinal), "yozuvchisiz agent: query ham, capability kaliti ham yo'q");

        // Dars almashsa yozuv yangi dars bilan qayta ishga tushadi; lease olinsa yozuv to'xtaydi.
        var current = Checks.Lesson;
        Func<(long, int)?> lease = () => (19_000, 19_000);
        var swap = new FakeSink();
        await using var swapRig = AgentRig.Create(recorder: new Recorder(swap));
        swapRig.Sim.Heartbeat = () => TestReply.Json(200, Lesson(current, lease()));
        swapRig.Agent.Start();
        await Checks.Eventually(() => swap.Starts == 1, "almashtirish: birinchi dars yozilmoqda");
        current = Checks.OtherLesson;
        await Checks.Eventually(() => swap.Starts == 2 && swap.Last?.LessonId == Checks.OtherLesson, "dars almashdi: yozuv yangi dars bilan");
        lease = () => null;
        await Checks.Eventually(() => swap.Events.Last() == "stop", "lease olindi: yozuv to'xtadi");
        var stops = swap.Stops;
        await swapRig.Agent.StopAsync();
        Check.True(swap.Stops >= stops, "Agent.StopAsync yozuvni to'xtatadi");
    }

    private static async Task Expiry()
    {
        // Ruxsat 1500 ms: to'xtash vaqti = min(expiresAt - hozir, leaseMs - o'tgan) - 500 ms. Hub yangilamaydi (heartbeat bir xil, qotgan lease).
        var sink = new FakeSink();
        long expiry = 0;
        await using var rig = AgentRig.Create(new AgentOptions
        {
            Heartbeat = TimeSpan.FromSeconds(30),
            PollWaitSeconds = 1,
            CapabilityCheck = TimeSpan.FromSeconds(30),
            OverlayTick = TimeSpan.FromMilliseconds(20),
        }, recorder: new Recorder(sink));
        rig.Sim.Heartbeat = () =>
        {
            expiry = Now + 1_500;
            return TestReply.Json(200, Lesson(Checks.Lesson, (1_500, 1_500)));
        };
        var started = Environment.TickCount64;
        rig.Agent.Start();
        await Checks.Eventually(() => sink.Starts == 1, "1500 ms ruxsat: yozuv boshlandi");
        await Checks.Eventually(() => sink.Stops >= 1, "ruxsat tugashidan oldin yozuv o'zi to'xtadi (hub javobisiz)", 3_000);
        var stoppedAt = Environment.TickCount64 - started;
        Check.True(stoppedAt is > 600 and < 1_400, $"to'xtash ~1000 ms da (ruxsat - 500 ms): {stoppedAt} ms");
        Check.True(Now < expiry, "to'xtash ruxsat tugashidan oldin");

        // leaseMs ham chegaralaydi: expiresAt uzoq, leaseMs qisqa (soat noto'g'ri).
        var skewed = new FakeSink();
        await using var rig2 = AgentRig.Create(new AgentOptions { Heartbeat = TimeSpan.FromSeconds(30), PollWaitSeconds = 1, CapabilityCheck = TimeSpan.FromSeconds(30) }, clock: new FakeClock { MonotonicMs = 5_000 }, recorder: new Recorder(skewed));
        rig2.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (600_000, 1_300)));
        var began = Environment.TickCount64;
        rig2.Agent.Start();
        await Checks.Eventually(() => skewed.Stops >= 1, "leaseMs qisqa: yozuv leaseMs - 500 ms da to'xtadi", 3_000);
        Check.True(Environment.TickCount64 - began < 1_300, "expiresAt uzoq bo'lsa ham leaseMs chegaralaydi");
        // Hub shu kompyuterdan 598.7 s oldinda (expiresAt - leaseMs): bo'laklar hub soatiga shu farq bilan o'giriladi.
        var ahead = skewed.Last!.HubClock + 5_000 - Now;
        Check.True(ahead is > 595_000 and <= 598_700, $"hub soati ruxsatdan olindi: {ahead}");

        // Muddati o'tgan yoki 500 ms dan kam lease: yozuv boshlanmaydi.
        var late = new FakeSink();
        await using var rig3 = AgentRig.Create(recorder: new Recorder(late));
        rig3.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (400, 19_000)));
        rig3.Agent.Start();
        await Checks.Eventually(() => rig3.Last == HubState.Online, "muddati tugayotgan lease: online");
        await Task.Delay(200);
        Check.Eq(late.Starts, 0, "500 ms dan kam qolgan ruxsat bilan yozuv boshlanmaydi");
    }

    private static async Task Interruptions()
    {
        // Heartbeat xatosi: yozuv darhol to'xtaydi.
        var sink = new FakeSink();
        await using var rig = AgentRig.Create(recorder: new Recorder(sink));
        var down = false;
        rig.Sim.Heartbeat = () => down ? TestReply.Json(503, """{"error":{"code":"upstream_unavailable","message":"x"}}""") : TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000)));
        rig.Agent.Start();
        await Checks.Eventually(() => sink.Starts == 1, "heartbeat xatosi: yozuv boshlandi");
        down = true;
        await Checks.Eventually(() => sink.Stops >= 1, "heartbeat xatosi: yozuv to'xtadi");
        down = false;
        await Checks.Eventually(() => sink.Starts == 2, "aloqa tiklandi: yozuv yangi ruxsat bilan qayta boshlandi");

        // Poll xatosi yozuvni to'xtatadi; javobi poll xatosi paytida kelgan heartbeat yozuvni qayta boshlamaydi (disconnects snapshot).
        var raced = new FakeSink();
        await using var polling = AgentRig.Create(recorder: new Recorder(raced), source: new BrokenSource());
        polling.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000))) with { DelayMs = 300 };
        polling.Agent.Start();
        await Checks.Eventually(() => raced.Starts == 1 && raced.Stops >= 1, "poll xatosi: yozuv to'xtadi");
        await Task.Delay(1_200);
        Check.Eq(raced.Starts, 1, "poll doim xato: heartbeat paytidagi uzilish yozuvni qayta boshlatmaydi");

        // Poll bir marta uzildi (hub yoki tarmoq): yozuv shu zahoti to'xtaydi va keyingi heartbeat uni yangi ruxsat bilan qayta boshlaydi.
        var blip = new FakeSink();
        var once = new OnceBrokenSource();
        await using var flaky = AgentRig.Create(recorder: new Recorder(blip), source: once);
        flaky.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000)));
        flaky.Agent.Start();
        await Checks.Eventually(() => blip.Starts == 1, "poll sinovi: yozuv boshlandi");
        once.Break = true;
        await Checks.Eventually(() => blip.Events.Count >= 3 && blip.Events.Take(3).SequenceEqual(["start 7d1f", "stop", "start 7d1f"]), "poll uzildi: yozuv to'xtadi, heartbeat qayta boshladi");

        // Capability yuborib bo'lmasa ham xuddi shunday.
        var capped = new FakeSink();
        await using var caps = AgentRig.Create(recorder: new Recorder(capped));
        caps.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000)));
        caps.Agent.Start();
        await Checks.Eventually(() => capped.Starts == 1, "capability sinovi: yozuv boshlandi");
        await caps.Agent.StopAsync();
        Check.True(capped.Events.Last() == "stop" && capped.Stops >= 1, "to'xtatilgan agent yozuvni to'xtatadi");
    }

    private sealed class OnceBrokenSource : ICommandSource
    {
        private int _broken;
        public volatile bool Break;

        public async Task<IReadOnlyList<System.Text.Json.JsonElement>> NextAsync(CancellationToken ct)
        {
            if (Break && Interlocked.Exchange(ref _broken, 1) == 0) throw new IOException("poll");
            await Task.Delay(20, ct);
            return [];
        }
    }

    // Poll yiqilishi 150 ms dan keyin keladi: poll yiqilgach keyingi poll yangi heartbeat'dan keyin bo'lgani uchun, yiqilish heartbeat so'rovi
    // (300 ms) ichiga tushishi uchun shuncha kutiladi.
    private sealed class BrokenSource : ICommandSource
    {
        public async Task<IReadOnlyList<System.Text.Json.JsonElement>> NextAsync(CancellationToken ct)
        {
            await Task.Delay(150, ct);
            throw new IOException("poll");
        }
    }

    // capability `classroom.recording` va holat satri (uploader holati bilan).
    private static async Task Reporting()
    {
        var sink = new FakeSink();
        var recorder = new Recorder(sink, new FakeClock(), TimeSpan.FromHours(1));
        await using var rig = AgentRig.Create(recorder: recorder);
        rig.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (19_000, 19_000)));
        rig.Agent.Start();
        await Checks.Eventually(() => rig.Sim.Capabilities.Any(c => c.Contains("\"classroom.recording\":{\"state\":\"available\"}", StringComparison.Ordinal)), "capability: classroom.recording available");

        sink.Fail("track_ended");
        await Checks.Eventually(() => rig.Sim.Capabilities.Any(c => c.Contains("\"state\":\"degraded\",\"reason\":\"capture_failed:track_ended\"", StringComparison.Ordinal)), "capability: degraded, capture_failed:<kod>");
        await Checks.Eventually(() => rig.Ui.Statuses.LastOrDefault()?.Recording == "unsupported", "holat: recording unsupported");

        // Yozuv to'xtagach spool yig'ilsa holat buffering, bo'shatilsa uploading.
        var store = new FakeStore();
        store.Put(1_000);
        var net = new FakeUploader { Fault = _ => new HubException(HubErrorKind.Network, null, null, null) };
        var upload = new SpoolUploader(store, net, 1_000, new SpoolUploaderOptions { BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(40), Poll = TimeSpan.FromMilliseconds(30) });
        await using var buffered = AgentRig.Create(recorder: new Recorder(new FakeSink()), upload: upload);
        buffered.Agent.Start();
        await Checks.Eventually(() => buffered.Ui.Statuses.LastOrDefault()?.Recording == "buffering", "yuklovchi buffering: holat buffering");
        await buffered.Agent.StopAsync();
        Check.Eq(upload.State, SpoolUploaderState.Idle, "agent to'xtasa yuklovchi ham to'xtaydi");
    }
}
