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
        await ExamWithoutHub();
        await ExamAfterRestart();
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

    // Hub uzildi (egasi qarori, 2026-12-25): imtihon yozuvi to'xtamaydi, ruxsatni agent o'zi yangilaydi. To'xtatishni faqat hub aytadi.
    private static async Task ExamWithoutHub()
    {
        var down = false;
        var root = () => WithExamLease(HubSim.NoLesson, 600, 600);
        var sink = new FakeSink();
        var recorder = new Recorder(sink, retry: TimeSpan.FromMilliseconds(200));
        var poll = new OnceBrokenSource();
        await using var rig = AgentRig.Create(recorder: recorder, source: poll);
        var file = Path.Combine(rig.Dir, "exam.json");
        rig.Sim.Heartbeat = () => down ? AgentRig.HubDown : TestReply.Json(200, root());
        rig.Agent.Start();
        await Checks.Eventually(() => sink.Starts == 1 && File.Exists(file), "imtihon: yozuv boshlandi va eslab qolindi");
        poll.Break = true;
        await Task.Delay(100);
        down = true;
        await Checks.Eventually(() => rig.Last == HubState.Offline, "imtihon: hub uzildi");
        var renews = sink.Renews.Count;
        await Task.Delay(1_500);
        Check.True(sink.Starts == 1 && sink.Stops == 0 && recorder.State == RecorderState.On, "poll va hub uzildi, ruxsat muddati (600 ms) ikki marta o'tdi: yozuv to'xtamadi");
        Check.True(sink.Renews.Count >= renews + 3 && sink.Renews.All(ms => ms == 600), "UI muddati hubsiz ham yangilanadi");
        sink.Fail("desktop_secure");
        await Checks.Eventually(() => sink.Starts == 2 && recorder.State == RecorderState.On, "hubsiz Win+L: ekran olish o'zi qayta boshlandi");

        down = false;
        await Checks.Eventually(() => rig.Last == HubState.Online, "imtihon: hub qaytdi");
        await Task.Delay(200);
        Check.Eq(sink.Starts, 2, "hub qaytdi, imtihon hali yoqiq: yozuv uzilmadi");
        root = () => HubSim.NoLesson;
        await Checks.Eventually(() => sink.Events.Last() == "stop" && !File.Exists(file), "imtihon paneldan o'chirildi: yozuv to'xtadi, eslatma o'chdi");
        down = true;
        await Task.Delay(800);
        Check.Eq(sink.Starts, 2, "o'chirilgan imtihon keyingi uzilishda qayta boshlanmaydi");

        // Hub qurilmani tanimadi (ketma-ket 401): uzilish emas, yozuv to'xtaydi.
        var denied = new FakeSink();
        await using var gone = AgentRig.Create(recorder: new Recorder(denied));
        var retired = false;
        gone.Sim.Heartbeat = () => retired ? TestReply.Json(401, """{"error":{"code":"unauthenticated","message":"x"}}""") : TestReply.Json(200, WithExamLease(HubSim.NoLesson, 600, 600));
        gone.Agent.Start();
        await Checks.Eventually(() => denied.Starts == 1, "rad etish sinovi: yozuv boshlandi");
        retired = true;
        await Checks.Eventually(() => denied.Events.Last() == "stop" && gone.Last == HubState.Rejected, "ro'yxatdan chiqarilgan qurilma: imtihon yozuvi to'xtadi");
        await Task.Delay(700);
        Check.True(denied.Starts == 1 && !File.Exists(Path.Combine(gone.Dir, "exam.json")), "rad etilgan qurilma qayta yozmaydi");

        // Dars va imtihon birga: hub uzilsa dars ruxsatsiz qoladi, imtihon davom etadi.
        var both = new FakeSink();
        await using var pair = AgentRig.Create(recorder: new Recorder(both));
        var cut = false;
        pair.Sim.Heartbeat = () => cut ? AgentRig.HubDown : TestReply.Json(200, WithExamLease(Lesson(Checks.Lesson, (19_000, 19_000)), 600, 600));
        pair.Agent.Start();
        await Checks.Eventually(() => both.Starts == 1 && both.Last?.LessonId == Checks.Lesson, "dars + imtihon: dars yozilmoqda");
        cut = true;
        await Checks.Eventually(() => both.Events.SequenceEqual(["start 7d1f", "stop", "start exam"]), "hub uzildi: dars yopildi, imtihon davom etdi");

        // Hub 7 kundan beri yo'q (kompyuter olib ketilgan): yozuv to'xtaydi.
        var far = new FakeSink();
        await using var away = AgentRig.Create(recorder: new Recorder(far));
        var lost = false;
        away.Sim.Heartbeat = () => lost ? AgentRig.HubDown : TestReply.Json(200, WithExamLease(HubSim.NoLesson, 600, 600));
        away.Agent.Start();
        await Checks.Eventually(() => far.Starts == 1, "muddat sinovi: yozuv boshlandi");
        lost = true;
        await Checks.Eventually(() => away.Last == HubState.Offline, "muddat sinovi: hub uzildi");
        away.Clock.MonotonicMs += (long)TimeSpan.FromDays(7).TotalMilliseconds - 60_000;
        await Task.Delay(500);
        Check.Eq(far.Stops, 0, "7 kun to'lmagan: yozuv davom etadi");
        away.Clock.MonotonicMs += 120_000;
        await Checks.Eventually(() => far.Events.Last() == "stop", "hub 7 kundan beri yo'q: yozuv to'xtadi");
        await Task.Delay(400);
        Check.Eq(far.Starts, 1, "muddat tugagach qayta boshlanmaydi");
    }

    // Kompyuter imtihon paytida o'chib yondi, hub esa yo'q: o'sha imtihon (bitta fayl) hub soatida davom etadi.
    private static async Task ExamAfterRestart()
    {
        var dir = Directory.CreateTempSubdirectory("ns-exam-").FullName;
        var file = Path.Combine(dir, "exam.json");
        try
        {
            // Kompyuter soati avval 90 s orqada, keyin bir kun oldinda: bo'laklar baribir hub vaqtida belgilanadi.
            var first = new FakeSink();
            await using (var rig = AgentRig.Create(dir: dir, clock: new FakeClock { MonotonicMs = 50_000, WallMs = Now - 90_000 }, keepDir: true, recorder: new Recorder(first)))
            {
                rig.Sim.Heartbeat = () => TestReply.Json(200, WithExamLease(HubSim.NoLesson, 19_000, 19_000));
                rig.Agent.Start();
                await Checks.Eventually(() => first.Starts == 1 && File.Exists(file), "qayta yonish: imtihon eslab qolindi");
                // Hub uzilgan paytda kompyuter soati bir kun oldinga surildi: farq hubsiz ham yangilanadi.
                rig.Sim.Heartbeat = () => AgentRig.HubDown;
                await Checks.Eventually(() => rig.Last == HubState.Offline, "qayta yonish: hub uzildi");
                var before = File.ReadAllText(file);
                rig.Clock.WallMs += 86_400_000;
                await Checks.Eventually(() => File.ReadAllText(file) != before, "uzilish paytida soat o'zgardi: eslatma yangilandi");
            }
            Check.True(first.Events.Last() == "stop" && File.Exists(file), "agent to'xtadi: yozuv to'xtadi, eslatma qoldi");
            var again = new FakeSink();
            await using (var rig = AgentRig.Create(dir: dir, clock: new FakeClock { MonotonicMs = 1_000, WallMs = Now - 90_000 + 86_400_000 }, keepDir: true, recorder: new Recorder(again)))
            {
                rig.Sim.Heartbeat = () => AgentRig.HubDown;
                rig.Agent.Start();
                await Checks.Eventually(() => again.Starts == 1, "hubsiz qayta yondi: imtihon yozuvi davom etdi");
                Check.True(again.Last is { LessonId: null, ExamAt: 1_790_000_000_000, SegmentSeconds: 60, Fps: 2, MaxWidth: 1920, BitrateKbps: 600, LeaseMs: 19_000 }, "o'sha imtihon va o'sha sozlama");
                Check.True(Math.Abs(again.Last!.HubClock!.Value + 1_000 - Now) < 10_000, "hub vaqti saqlangan farqdan tiklandi");
                rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
                await Checks.Eventually(() => again.Events.Last() == "stop" && !File.Exists(file), "uzilish paytida o'chirilgan imtihon: hub qaytgach to'xtadi");
            }

            // Kompyuter sanasi oylab orqada: 7 kunlik chegara baribir ishlaydi.
            File.WriteAllText(file, Saved(600, Now + 90L * 86_400_000));
            var late = new FakeSink();
            await using (var rig = AgentRig.Create(dir: dir, clock: new FakeClock { MonotonicMs = 1_000, WallMs = Now }, keepDir: true, recorder: new Recorder(late)))
            {
                rig.Sim.Heartbeat = () => AgentRig.HubDown;
                rig.Agent.Start();
                await Checks.Eventually(() => late.Starts == 1, "sana orqada: imtihon davom etadi");
                rig.Clock.MonotonicMs += (long)TimeSpan.FromDays(7).TotalMilliseconds + 60_000;
                await Checks.Eventually(() => late.Events.Last() == "stop", "sana orqada: hub 7 kun yo'q, yozuv to'xtadi");
            }

            string Saved(int lease, long seen) => $$"""{"segmentSeconds":10,"fps":2,"maxWidth":1920,"bitrateKbps":600,"leaseMs":{{lease}},"hubOffsetMs":0,"seenAt":{{seen}}}""";
            foreach (var (text, why, starts) in new[]
            {
                (Saved(20_000, Now - 6L * 86_400_000), "6 kunlik eslatma", 1), (Saved(20_000, Now - 8L * 86_400_000), "8 kunlik eslatma", 0),
                (Saved(0, Now), "yaroqsiz eslatma", 0), ("{", "buzilgan eslatma", 0),
            })
            {
                File.WriteAllText(file, text);
                var old = new FakeSink();
                await using var rig = AgentRig.Create(dir: dir, clock: new FakeClock { MonotonicMs = 1_000, WallMs = Now }, keepDir: true, recorder: new Recorder(old));
                rig.Sim.Heartbeat = () => AgentRig.HubDown;
                rig.Agent.Start();
                await Checks.Eventually(() => rig.Last == HubState.Offline, $"{why}: offline");
                await Task.Delay(150);
                Check.True(File.Exists(file), $"{why}: hub javob bermaguncha fayl o'chirilmaydi");
                Check.Eq(old.Starts, starts, $"{why}: yozuv {(starts == 1 ? "davom etadi" : "boshlanmaydi")}");
                rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
                await Checks.Eventually(() => !File.Exists(file), $"{why}: hub imtihon yo'q dedi, fayl o'chdi");
            }
        }
        finally { Directory.Delete(dir, true); }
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

        // Dars ruxsati 1500 ms, hub boshqa yangilamaydi: tugagach UI ulansa ham yozuv boshlanmaydi.
        var late = new FakeSink { StartResult = _ => new InvalidOperationException("ui_unavailable") };
        await using var expired = AgentRig.Create(new AgentOptions { Heartbeat = TimeSpan.FromSeconds(30), PollWaitSeconds = 1, CapabilityCheck = TimeSpan.FromSeconds(30) }, recorder: new Recorder(late));
        expired.Sim.Heartbeat = () => TestReply.Json(200, Lesson(Checks.Lesson, (1_500, 1_500)));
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
        var upload = new SpoolUploader(store, net, () => 1_000, new SpoolUploaderOptions { BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(40), Poll = TimeSpan.FromMilliseconds(30) });
        await using var buffered = AgentRig.Create(recorder: new Recorder(new FakeSink()), upload: upload);
        buffered.Agent.Start();
        await Checks.Eventually(() => buffered.Ui.Statuses.LastOrDefault()?.Recording == "buffering", "yuklovchi buffering: holat buffering");
        await buffered.Agent.StopAsync();
        Check.Eq(upload.State, SpoolUploaderState.Idle, "agent to'xtasa yuklovchi ham to'xtaydi");
    }
}
