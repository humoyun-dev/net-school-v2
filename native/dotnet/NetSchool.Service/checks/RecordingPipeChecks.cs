using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Service;

// Xizmat tomonidagi yozuv sessiyasi: UI belgini tasdiqlamaguncha start tugamaydi, bo'lak faqat shu sessiyaga va xizmat bergan darsga
// yoziladi, UI uzilsa/xato bersa Recorder xabardor, to'xtatish oxirgi bo'lakni kutadi. Bo'laklar faqat spool fayllarida.
internal static class RecordingPipeChecks
{
    private static readonly byte[] Mp4 = [0, 0, 0, 24, .. "ftypisom"u8, 0, 0, 2, 0, .. "isomiso2"u8, .. "payload"u8];
    private static RecordingStart Start(int segmentSeconds = 60) => new(Guid.Parse("1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5"), segmentSeconds, 2, 1920, 600, 19_000);
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static RecordingSpool NewSpool(out string root, Action? verify = null)
    {
        root = Directory.CreateTempSubdirectory("ns-svc-rec-").FullName;
        return new RecordingSpool(Path.Combine(root, "spool"), Path.Combine(root, "archive"), Path.Combine(root, "upload-tmp"), verify);
    }

    public static async Task RunAsync()
    {
        await Lifecycle();
        await Exam();
        await Rejections();
        await Endings();
        await DirsAsync();
        await MaintenanceGate();
        await SpoolFailures();
        await StaleRun();
        await Detached();
        await LateUi();
        await ClockBack();
        await HubClock();
    }

    // Ishlab turgan sessiya paytida spool ajratilsa (tozalagich tekshiruvi yiqildi) jim tashlash emas: UI to'xtatiladi, Recorder `degraded`, seans saqlanadi.
    // Tekshiruv (ACL/IO) holat qulfi ostida emas; tozalagich yopilgach ishlab turgan o'tish spool'ni qayta ulamaydi.
    private static async Task Detached()
    {
        var spool = NewSpool(out var root);
        var holder = new SpoolHolder();
        var attachment = new SpoolAttachment(holder, spool);
        var failures = new List<string>();
        var logs = new List<string>();
        var ui = new PipeStudentUi { SpoolSource = () => holder.Current, RecordingFailed = failures.Add, RecordingLog = logs.Add };
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        var starting = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));
        var t0 = Now;
        await Segment(client, ask.Gen, t0, 1_000, Mp4);
        await Wait(() => spool.List().Count == 1, "spool ulangan: bo'lak qabul qilindi");
        Check.True(holder.Attached, "spool ulangan: Attached");
        attachment.Trust(false);
        Check.True(!holder.Attached && holder.List().Count == 0, "spool ajratilgan: Attached false, ro'yxat bo'sh (yuklovchi buni bo'laklar yo'qoldi deb o'ylamasligi kerak)");
        await Segment(client, ask.Gen, t0 + 1_000, 1_000, Mp4);
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, ask.Gen, "ishlab turgan sessiya paytida spool ajratildi: UI ga stop boradi");
        await Wait(() => failures.SequenceEqual(["spool_unavailable"]), "Recorder'ga spool_unavailable xabari yetdi (degraded)");
        Check.True(logs.Count == 1 && logs[0] == "recording: spool detached" && ui.Connected && spool.List().Count == 1, "sabab kodi jurnalda (payloadsiz), seans saqlandi, yangi bo'lak yozilmadi");

        // Tekshiruv qulf ostida emas: u uzoq davom etganda holat/quvur qulfi (`Connected`) to'silmaydi.
        var gate = new ManualResetEventSlim();
        var slow = new RecordingSpool(Path.Combine(root, "s-spool"), Path.Combine(root, "s-archive"), Path.Combine(root, "s-tmp"), () => gate.Wait(TimeSpan.FromSeconds(10)));
        holder.Current = slow;
        // Boshqa ipda: tekshiruv sinxron bajariladi va chaqiruvchi ipni to'sadi.
        var blocked = Task.Run(() => ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None));
        await Task.Delay(200);
        Check.True(await Task.Run(() => ui.Connected).WaitAsync(TimeSpan.FromSeconds(1)), "spool tekshiruvi sekin: quvur holat qulfi to'silmaydi");
        gate.Set();
        var after = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = after.Gen });
        await blocked.WaitAsync(TimeSpan.FromSeconds(5));

        // Tozalagich yopilishi bilan ishlab turgan o'tish ulanishni qayta tiklay olmaydi.
        var gateTwo = new ManualResetEventSlim();
        var guarded = new RecordingSpool(Path.Combine(root, "g-spool"), Path.Combine(root, "g-archive"), Path.Combine(root, "g-tmp"), () => gateTwo.Wait(TimeSpan.FromSeconds(10)));
        var holderTwo = new SpoolHolder();
        var second = new SpoolAttachment(holderTwo, guarded);
        var maintenance = new RecordingMaintenance(guarded, trust: second.Trust);
        var pass = Task.Run(maintenance.RunOnce);
        await Task.Delay(200);
        second.Dispose();
        gateTwo.Set();
        await pass.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(holderTwo.Current == null, "yopilgan ulanish: kechikkan Trust(true) eskirgan spool'ni qayta ulamaydi");

        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // M2: almashtirilgan (eski) sessiyaning kechikkan `recordingStarted` i na eskisini, na yangisini yoqadi; bo'lak ikkalasiga ham rad etiladi,
    // faqat yangi sessiyaning o'z tasdig'idan keyin qabul qilinadi.
    private static async Task StaleRun()
    {
        var spool = NewSpool(out var root);
        var ui = new PipeStudentUi { Spool = spool };
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        var a = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var askA = await PipeChecks.Next<RecordingStartMessage>(client);
        var b = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var stopA = await PipeChecks.Next<RecordingStopMessage>(client);
        var askB = await PipeChecks.Next<RecordingStartMessage>(client);
        Check.True(stopA.Gen == askA.Gen && askB.Gen > askA.Gen, "yangi start eskisiga stop yuboradi");
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = askA.Gen });
        await Segment(client, askA.Gen, Now, 1_000, Mp4);
        await Segment(client, askB.Gen, Now, 1_000, Mp4);
        await Task.Delay(200);
        Check.True(spool.List().Count == 0 && !b.IsCompleted, "eski sessiya tasdig'i yangisini yoqmaydi: ikkala sessiyaga bo'lak rad etiladi");
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = askB.Gen });
        await b.WaitAsync(TimeSpan.FromSeconds(5));
        await Segment(client, askB.Gen, Now + 1, 1_000, Mp4);
        await Wait(() => spool.List().Count == 1, "yangi sessiya o'z tasdig'idan keyin bo'lak qabul qiladi");
        _ = a.Exception;
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // Zanjir tekshiruvi (Win32 xatosi bilan ham) iste'molchilarni yiqitmaydi: yuklovchi sikli davom etadi va tiklanganda arxivlaydi (qayta yuklamasdan),
    // quvur seansi saqlanadi, yozuv `spool_unavailable` bilan to'xtaydi va yangi start shu sababli rad etiladi (belgi chizilmaydi).
    private static async Task SpoolFailures()
    {
        const string d = @"D:\NetSchool\yozuvlar";
        var broken = false;
        var paths = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, _ => { if (broken) throw new System.ComponentModel.Win32Exception(1314); }, _ => { }, _ => { }, _ => { });
        broken = true;
        var translated = Check.Throws<IOException>(paths.Verify, "Verify: Win32Exception IOException ga o'raladi (iste'molchilar kutmagan istisno olmaydi)");
        Check.True(translated.InnerException is System.ComponentModel.Win32Exception, "asl Win32 xatosi InnerException da");
        var localBroken = false;
        var local = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => false, _ => { }, _ => { }, _ => { if (localBroken) throw new System.ComponentModel.Win32Exception(5); }, _ => { });
        localBroken = true;
        Check.Throws<IOException>(local.Verify, "ProgramData Verify: Win32Exception ham IOException");
        Check.Throws<UnauthorizedAccessException>(() => RecordingDirs.Resolve(@"C:\ProgramData", d, _ => false, _ => { }, _ => { }, _ => throw new UnauthorizedAccessException("x"), _ => { }).Verify(), "UnauthorizedAccessException o'zgarishsiz o'tadi");

        // Yuklovchi: spool zanjiri ishonchsiz paytida arxivlash yiqiladi, sikl o'lmaydi, tiklangach arxivlaydi; hub'ga bir marta yuklangan.
        broken = false;
        var spool = NewSpool(out var root, paths.Verify);
        var entry = spool.Add(Guid.Parse("1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5"), Now - 5_000, 1_000, Mp4);
        broken = true;
        var uploads = new CountingUploader();
        var uploader = new SpoolUploader(spool, uploads, () => RecordingLimits.SpoolMinBytes,
            new SpoolUploaderOptions { BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(60), Poll = TimeSpan.FromMilliseconds(30) });
        uploader.Start();
        await Wait(() => uploads.Count == 1 && uploader.State == SpoolUploaderState.Buffering, "arxivlash yiqildi: yuklovchi buffering, bo'lak bir marta yuklandi");
        await Task.Delay(300);
        Check.True(uploads.Count == 1 && File.Exists(Path.Combine(spool.SpoolDir, entry.Key)), "zanjir ishonchsiz: bo'lak qayta yuklanmadi va spool'da qoldi");
        broken = false;
        await Wait(() => File.Exists(Path.Combine(spool.ArchiveDir, entry.Key)) && !File.Exists(Path.Combine(spool.SpoolDir, entry.Key)), "zanjir tiklandi: sikl tirik, bo'lak arxivlandi");
        Check.Eq(uploads.Count, 1, "jami bir marta yuklandi (qayta yuklash yo'q)");
        await uploader.StopAsync();

        // Quvur: bo'lak yozilmaganda (zanjir ishonchsiz) seans uzilmaydi, UI to'xtatiladi, Recorder'ga `spool_unavailable` xabari boradi.
        var failures = new List<string>();
        var ui = new PipeStudentUi { Spool = spool, RecordingFailed = failures.Add };
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        var starting = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));
        broken = true;
        await Segment(client, ask.Gen, Now, 1_000, Mp4);
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, ask.Gen, "spool yozilmadi: UI ga stop boradi (kadr olish davom etmaydi)");
        await Wait(() => failures.SequenceEqual(["spool_unavailable"]), "Recorder'ga spool_unavailable xabari yetdi (capability degraded)");
        Check.True(ui.Connected, "quvur seansi saqlandi (kutilmagan istisno seansni uzmadi)");
        // Yangi start: Verify yiqilsa `recording` yuborilmaydi (belgi chizilmaydi).
        var rejected = await Check.ThrowsAsync<InvalidOperationException>(() => ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(2), CancellationToken.None), "zanjir ishonchsiz: yozuv boshlanmaydi");
        Check.Eq(rejected.Message, "spool_unavailable", "sabab spool_unavailable");
        broken = false;
        var again = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var second = await PipeChecks.Next<RecordingStartMessage>(client); // oldingi rad etilgan start xabar yubormagan: birinchi xabar shu
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = second.Gen });
        await again.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(second.Gen > ask.Gen, "tiklangach yozuv qayta boshlanadi");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    private sealed class CountingUploader : IRecordingUploader
    {
        private int _count;
        public int Count => Volatile.Read(ref _count);

        public Task UploadAsync(SpoolEntry entry, Stream bytes, CancellationToken ct)
        {
            Interlocked.Increment(ref _count);
            return Task.CompletedTask;
        }
    }

    private sealed class Probe(Action onDispose) : IDisposable
    {
        public void Dispose() => onDispose();
    }

    // Saqlash muddati tozalagichi eski stek yo'q bo'lganda ishlaydi, profil (agent) holatiga bog'liq emas va papkalar tayyorlanmasa xizmat yiqilmaydi.
    private static async Task MaintenanceGate()
    {
        var clock = new FakeClock();
        var legacy = new FakeLegacy();
        var started = 0;
        var disposed = 0;
        var agents = 0;
        var fail = false;
        var service = new StudentService(legacy, new FakeHost { Current = null }, _ =>
        {
            agents++;
            return null; // profil buzilgan: agent ishga tushmaydi
        }, clock, startMaintenance: () =>
        {
            started++;
            return fail ? throw new IOException("papka") : new Probe(() => disposed++);
        });
        var tick = (long)service.Options.Tick.TotalMilliseconds;
        async Task For(long ms)
        {
            for (long t = 0; t < ms; t += tick)
            {
                await service.TickAsync();
                clock.Advance(tick);
            }
        }
        await For(130_000);
        Check.True(started == 0 && agents == 0, "eski stek turganda saqlash muddati tozalagichi ham, agent ham ishga tushmaydi (Electron spool'i olib qo'yilmaydi)");
        legacy.Value = false;
        await For(61_000);
        Check.True(started == 1 && agents >= 1, "eski stek ketgach tozalagich ishga tushdi, agent profil yo'qligidan null qaytarsa ham");
        await For(130_000);
        Check.True(started == 1 && agents >= 2, "tozalagich bir marta ishga tushadi, agent har tekshiruvda qayta uriniladi");
        legacy.Value = true;
        await For(61_000);
        Check.True(disposed == 1, "eski stek qaytsa tozalagich to'xtatiladi");
        legacy.Value = false;
        await For(61_000);
        Check.True(started == 2, "eski stek yana ketsa tozalagich qayta ishga tushadi");
        await service.ShutdownAsync();
        Check.True(disposed == 2, "xizmat to'xtaganda tozalagich to'xtatiladi");

        // Papkalar tayyorlanmadi (ProgramData ishonchsiz): xizmat yiqilmaydi, agent yozuvsiz ishlaydi, har tekshiruvda qayta uriniladi.
        fail = true;
        started = 0;
        agents = 0;
        var broken = new StudentService(new FakeLegacy { Value = false }, new FakeHost { Current = null }, _ =>
        {
            agents++;
            return null;
        }, clock, startMaintenance: () => started++ >= 0 ? throw new IOException("papka") : null);
        for (long t = 0; t < 130_000; t += tick)
        {
            await broken.TickAsync();
            clock.Advance(tick);
        }
        Check.True(started >= 2 && agents >= 2, "papkalar tayyorlanmasa xizmat yiqilmaydi: agent ishga tushirilaveradi, tozalagich qayta uriniladi");
    }

    private static async Task Lifecycle()
    {
        var spool = NewSpool(out var root);
        // Turgan soat: haqiqiysida devor va monoton soat yaxlitlanishi 1 ms farq berib, aniq taqqoslashni goho buzardi.
        var ui = new PipeStudentUi { Spool = spool, Clock = new FakeClock() };
        var logs = new List<string>();
        ui.RecordingLog = logs.Add;
        await Check.ThrowsAsync<InvalidOperationException>(() => ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(5), CancellationToken.None), "UI ulanmagan: yozuv boshlanmaydi (ui_unavailable)");
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);

        ui.RenewRecording(5_000); // sessiya yo'q: UI ga hech narsa ketmaydi (keyingi xabar `recording` bo'lishi shart)
        var starting = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        ui.RenewRecording(5_000); // UI hali tasdiqlamagan: yangilash yuborilmaydi
        Check.True(ask is { SegmentSeconds: 60, Fps: 2, MaxWidth: 1920, BitrateKbps: 600, LeaseMs: 19_000 }, "UI ga yo'riqnoma va ruxsat muddati boradi (dars identifikatori yo'q)");
        await Task.Delay(100);
        Check.True(!starting.IsCompleted, "belgi chizilishi tasdiqlanmaguncha start tugamaydi");
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen + 1000 });
        await Task.Delay(100);
        Check.True(!starting.IsCompleted, "begona gen tasdig'i start'ni tugatmaydi");
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(true, "UI belgi chizilganini tasdiqlagach start tugadi");

        // Ruxsat yangilanishi UI ga shu gen bilan boradi (sessiya boshlanmaguncha yoki tugagach emas).
        ui.RenewRecording(15_000);
        var lease = await PipeChecks.Next<RecordingLeaseMessage>(client);
        Check.True(lease.Gen == ask.Gen && lease.LeaseMs == 15_000, "ishlab turgan yozuvga recordingLease shu gen va muddat bilan boradi");

        var t0 = ui.Clock.WallMs;
        await Segment(client, ask.Gen, t0, 1_000, Mp4);
        await Wait(() => spool.List().Count == 1, "yaroqli bo'lak spool'ga yozildi");
        var entry = spool.List()[0];
        Check.True(entry.LessonId == Start().LessonId && entry.StartedAt == t0 && entry.DurationMs == 1_000 && entry.Key.EndsWith(".mp4", StringComparison.Ordinal), "bo'lak xizmat bergan darsga va UI aytgan vaqtga yozildi");
        Check.True(File.ReadAllBytes(Path.Combine(spool.SpoolDir, entry.Key)).SequenceEqual(Mp4), "baytlar o'zgarishsiz spool faylida");

        // To'xtatish: xizmat stop yuboradi, UI oxirgi bo'lakni beradi va to'xtaganini aytadi; oxirgi bo'lak qabul qilinadi.
        var stopping = ui.StopRecordingAsync(TimeSpan.FromSeconds(5));
        var stop = await PipeChecks.Next<RecordingStopMessage>(client);
        Check.Eq(stop.Gen, ask.Gen, "recordingStop shu gen bilan");
        await Segment(client, ask.Gen, t0 + 1_000, 500, Mp4);
        await PipeChecks.Send(client, new RecordingStoppedMessage { Gen = ask.Gen });
        await stopping.WaitAsync(TimeSpan.FromSeconds(5));
        await Wait(() => spool.List().Count == 2, "to'xtatish paytida kelgan oxirgi bo'lak ham qabul qilindi");
        await Segment(client, ask.Gen, t0 + 2_000, 500, Mp4);
        await Task.Delay(150);
        Check.Eq(spool.List().Count, 2, "to'xtagan sessiyaga bo'lak qabul qilinmaydi");
        Check.Eq(logs.Count, 0, "oddiy yozuvda jurnal yo'q (bayt va yo'l yozilmaydi)");

        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // Imtihon (darssiz) sessiyasi: start lessonId'siz keladi, xizmat bo'lakni spool'ga imtihon payti bilan yozadi (declare `captureMode: exam`, lessonId yo'q).
    private static async Task Exam()
    {
        var spool = NewSpool(out var root);
        var ui = new PipeStudentUi { Spool = spool };
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        var starting = ui.StartRecordingAsync(Start() with { LessonId = null, ExamAt = 1_790_000_000_123 }, TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));
        var t0 = Now;
        await Segment(client, ask.Gen, t0, 1_000, Mp4);
        await Wait(() => spool.List().Count == 1, "imtihon: darssiz bo'lak spool'ga yozildi");
        var entry = spool.List()[0];
        Check.True(entry.LessonId == null && entry.Key.EndsWith("_exam-1790000000123.mp4", StringComparison.Ordinal),
            "imtihon bo'lagi lessonId'siz (nom `..._exam-<boshlangan payt>.mp4`): uploader uni captureMode=exam, lessonId'siz e'lon qiladi");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // O'quvchi hali kirmagan (UI yo'q): start yiqildi. UI ulangan zahoti xizmat xabardor bo'ladi va o'sha payt yozuv boshlana oladi.
    private static async Task LateUi()
    {
        var spool = NewSpool(out var root);
        var ui = new PipeStudentUi { Spool = spool };
        var recorder = new Recorder(new UiRecordingSink(ui));
        ui.UiConnected = () => _ = recorder.StartAsync(Start(), now: true);
        await recorder.StartAsync(Start());
        Check.True(recorder is { State: RecorderState.Unsupported, Failure: "ui_unavailable" }, "UI yo'q: yozuv boshlanmadi (ui_unavailable)");
        for (var i = 0; i < 2; i++)
        {
            var (server, client) = await PipeChecks.Pair();
            var run = ui.RunAsync(server, CancellationToken.None);
            await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
            var ask = await PipeChecks.Next<RecordingStartMessage>(client).WaitAsync(TimeSpan.FromSeconds(5));
            await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
            await Wait(() => recorder.State == RecorderState.On, i == 0 ? "UI ulandi: yozuv shu zahoti boshlandi" : "UI qayta ulandi: yozuv shu zahoti davom etdi");
            await client.DisposeAsync();
            await run.WaitAsync(TimeSpan.FromSeconds(5));
            await server.DisposeAsync();
            await Wait(() => recorder is { State: RecorderState.Unsupported, Failure: "ui_disconnected" }, "UI uzildi: yozuv to'xtadi");
        }
        Directory.Delete(root, true);
    }

    // PC soati yozuv paytida bir soat orqaga surildi: hech bir bo'lak yo'qolmaydi, yozuv shu sessiyada davom etadi. Takroriy, eski soatdagi va
    // ma'nosiz vaqtli bo'laklar baribir rad etiladi, `seq` esa faqat o'sadi.
    private static async Task ClockBack()
    {
        var spool = NewSpool(out var root);
        var clock = new FakeClock();
        var ui = new PipeStudentUi { Spool = spool, Clock = clock };
        var logs = new List<string>();
        ui.RecordingLog = logs.Add;
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        var starting = ui.StartRecordingAsync(Start(10), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));

        var t0 = clock.WallMs;
        clock.Advance(10_000);
        await Segment(client, ask.Gen, t0, 10_000, Mp4);
        await Wait(() => spool.List().Count == 1, "soat surilishidan oldingi bo'lak qabul qilindi");
        // Ikkinchi bo'lak ichida soat surildi: u eski soatda boshlangan, yangi soatda esa kelajakda.
        clock.Advance(10_000);
        clock.WallMs -= 3_600_000;
        await Segment(client, ask.Gen, t0 + 10_000, 10_000, Mp4);
        await Wait(() => spool.List().Count == 2, "surilish ichidagi bo'lak ham qabul qilindi");
        var t1 = clock.WallMs;
        clock.Advance(10_000);
        await Segment(client, ask.Gen, t1, 10_000, Mp4);
        await Wait(() => spool.List().Count == 3, "keyingi bo'lak yangi soat bilan qabul qilindi: yozuv soat yetib olishini kutmadi");
        clock.Advance(10_000);
        await Segment(client, ask.Gen, t1, 10_000, Mp4);
        await Segment(client, ask.Gen, t1 - 20_000, 10_000, Mp4);
        await Segment(client, ask.Gen, t0, 10_000, Mp4);
        await Segment(client, ask.Gen, long.MaxValue, 10_000, Mp4);
        await Segment(client, ask.Gen, t1 + 10_000, 10_000, Mp4);
        await Wait(() => spool.List().Count == 4, "yozuv davom etmoqda");
        await Wait(() => logs.Count == 4, "takroriy, orqaga qaytgan, eski soatdagi va ma'nosiz vaqtli bo'laklar rad etildi");
        var seqs = spool.List().OrderBy(e => e.Seq).Select(e => e.StartedAt);
        Check.True(seqs.SequenceEqual([t0, t1 - 10_000, t1, t1 + 10_000]) && spool.List().Select(e => e.Seq).Distinct().Count() == 4, "seq yozilish tartibida o'sadi, takrorlanmaydi");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // Kompyuter soati hubdan oldinda yoki orqada: bo'lak hub vaqti bilan yoziladi, aks holda hub uni ruxsatdan tashqarida deb rad etib, u o'chardi.
    // Yozuv paytida soat to'g'rilansa ham (NTP) vaqt uzilmaydi.
    private static async Task HubClock()
    {
        foreach (var ahead in new[] { 25_000L, 300_000, -300_000 })
        {
            var spool = NewSpool(out var root);
            var clock = new FakeClock { MonotonicMs = 7_000 };
            var hub = clock.WallMs - ahead;
            var ui = new PipeStudentUi { Spool = spool, Clock = clock };
            var (server, client) = await PipeChecks.Pair();
            var run = ui.RunAsync(server, CancellationToken.None);
            await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
            await PipeChecks.Connected(ui);
            var starting = ui.StartRecordingAsync(Start(10) with { HubClock = hub - clock.MonotonicMs }, TimeSpan.FromSeconds(10), CancellationToken.None);
            var ask = await PipeChecks.Next<RecordingStartMessage>(client);
            await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
            await starting.WaitAsync(TimeSpan.FromSeconds(5));

            var t0 = clock.WallMs;
            clock.Advance(10_000);
            await Segment(client, ask.Gen, t0, 10_000, Mp4);
            await Wait(() => spool.List().Count == 1, $"{ahead}: birinchi bo'lak");
            // Ikkinchi bo'lak o'rtasida soat hub vaqtiga to'g'rilandi: boshi eski soatda yozilgan.
            clock.Advance(5_000);
            clock.WallMs -= ahead;
            clock.Advance(5_000);
            await Segment(client, ask.Gen, t0 + 10_000, 10_000, Mp4);
            await Wait(() => spool.List().Count == 2, $"{ahead}: surilish ichidagi bo'lak ham yozildi");
            var t2 = clock.WallMs;
            clock.Advance(10_000);
            await Segment(client, ask.Gen, t2, 10_000, Mp4);
            long[] want = [hub, hub + 10_000, hub + 20_000];
            await Wait(() => spool.List().Count == 3, $"{ahead}: soat to'g'rilangandan keyin ham yoziladi");
            Check.True(spool.List().Select(e => e.StartedAt).SequenceEqual(want), $"{ahead}: bo'laklar hub vaqtida: {string.Join(", ", spool.List().Select(e => e.StartedAt - hub))}");
            // Hubning o'z soati 25 s orqaga to'g'rilandi: keyingi heartbeat'dan bo'laklar yangi hub vaqtida (aks holda dars oxirigacha rad etilardi).
            ui.RenewRecording(15_000, hub + 30_000 - 25_000 - clock.MonotonicMs);
            await PipeChecks.Next<RecordingLeaseMessage>(client);
            var t3 = clock.WallMs;
            clock.Advance(10_000);
            await Segment(client, ask.Gen, t3, 10_000, Mp4);
            await Wait(() => spool.List().Any(e => e.StartedAt == hub + 5_000), $"{ahead}: hub soati o'zgarsa bo'lak yangi hub vaqtida");
            await client.DisposeAsync();
            await run.WaitAsync(TimeSpan.FromSeconds(5));
            await server.DisposeAsync();
            Directory.Delete(root, true);
        }
    }

    // Boshqa oqimda bajariladigan o'zgarishni kutish.
    private static async Task Wait(Func<bool> probe, string name, int ms = 5_000)
    {
        var deadline = Environment.TickCount64 + ms;
        while (!probe())
        {
            if (Environment.TickCount64 > deadline) throw new InvalidOperationException($"YIQILDI: {name} (vaqtida bajarilmadi)");
            await Task.Delay(10);
        }
        Console.WriteLine($"OK {name}");
    }

    private static Task Segment(Stream client, long gen, long startedAt, long durationMs, byte[] bytes) =>
        PipeFrame.WriteAsync(client, new RecordingSegmentMessage { Gen = gen, StartedAt = startedAt, DurationMs = durationMs }, bytes);

    // Xizmat bo'lakni qabul qilmaydigan hamma holat: sessiya yo'q, begona gen, vaqt, video emas, takror/orqaga vaqt.
    private static async Task Rejections()
    {
        var spool = NewSpool(out var root);
        var ui = new PipeStudentUi { Spool = spool, Clock = new FakeClock() };
        var logs = new List<string>();
        ui.RecordingLog = logs.Add;
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);

        var t0 = ui.Clock.WallMs;
        await Segment(client, 1, t0, 1_000, Mp4);
        await Task.Delay(100);
        Check.Eq(spool.List().Count, 0, "yozuv sessiyasi yo'q: bo'lak qabul qilinmaydi (so'ralmagan)");

        var starting = ui.StartRecordingAsync(Start(30), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        // Belgi tasdiqlanmaguncha (recordingStarted dan oldin) bo'lak qabul qilinmaydi.
        await Segment(client, ask.Gen, t0 + 1, 1_000, Mp4);
        await Task.Delay(150);
        Check.Eq(spool.List().Count, 0, "recordingStarted dan oldingi bo'lak qabul qilinmaydi");
        // M2: begona gen tasdig'i `Running` ni qo'ymaydi (bo'lak hamon rad etiladi, start tugamaydi).
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen + 1000 });
        await Segment(client, ask.Gen, t0 + 2, 1_000, Mp4);
        await Task.Delay(150);
        Check.True(spool.List().Count == 0 && !starting.IsCompleted, "begona gen tasdig'idan keyin ham bo'lak qabul qilinmaydi (Running faqat mos gen uchun)");
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = ask.Gen });
        await starting.WaitAsync(TimeSpan.FromSeconds(5));

        await Segment(client, ask.Gen + 1, t0, 1_000, Mp4);
        await Segment(client, ask.Gen, t0 - 60_000, 1_000, Mp4);
        await Segment(client, ask.Gen, t0 + 120_000, 1_000, Mp4);
        await Segment(client, ask.Gen, t0, 36_000, Mp4);
        await Segment(client, ask.Gen, t0, 1_000, "MZ this is not a recording at all"u8.ToArray());
        await Task.Delay(300);
        Check.Eq(spool.List().Count, 0, "begona gen, sessiyadan oldingi/kelajakdagi vaqt, juda uzun davomiylik va video bo'lmagan baytlar rad etildi");
        Check.True(logs.Count >= 4 && logs.All(l => l.StartsWith("recording: segment rejected (", StringComparison.Ordinal) && !l.Contains("MZ", StringComparison.Ordinal)), $"rad sabablari jurnalda, baytsiz ({logs.Count})");

        await Segment(client, ask.Gen, t0 + 10, 1_000, Mp4);
        await Wait(() => spool.List().Count == 1, "yaroqli bo'lak qabul qilindi");
        await Segment(client, ask.Gen, t0 + 10, 1_000, Mp4);
        await Segment(client, ask.Gen, t0 + 5, 1_000, Mp4);
        await Task.Delay(200);
        Check.Eq(spool.List().Count, 1, "takror yoki orqaga qaytgan boshlanish vaqti rad etildi");

        // UI xizmat bermaydigan tur yuborsa (recording) ulanish uziladi.
        await PipeChecks.Violation(new PipeStudentUi(), s => PipeChecks.Send(s, new HelloMessage { Version = "x" }).ContinueWith(_ => PipeFrame.WriteAsync(s, new RecordingStartMessage { Gen = 1, SegmentSeconds = 1, Fps = 1, MaxWidth = 320, BitrateKbps = 50, LeaseMs = 1 }, ReadOnlyMemory<byte>.Empty)).Unwrap(),
            "UI `recording` (xizmat turi) yubora olmaydi: ulanish uziladi");

        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // Uzilishlar: UI xato berdi, UI uzildi, start vaqtida xato/muddat/bekor qilish, stop javobsiz.
    private static async Task Endings()
    {
        var spool = NewSpool(out var root);
        var ui = new PipeStudentUi { Spool = spool };
        var failures = new List<string>();
        ui.RecordingFailed = failures.Add;
        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);

        // UI boshlay olmadi: sabab start'ning istisnosi (xavfsiz kod).
        var failing = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingFailedMessage { Gen = ask.Gen, Reason = "gdi_failed" });
        var error = await Check.ThrowsAsync<InvalidOperationException>(() => failing, "UI belgi chiza olmadi: start sabab bilan tugaydi");
        Check.True(error.Message == "gdi_failed" && failures.Count == 0, "sabab kodi saqlandi, Recorder'ga 'uzildi' xabari ketmadi (start xatosi)");

        // Muddat: UI javob bermasa start_timeout va xizmat stop yuboradi.
        var late = ui.StartRecordingAsync(Start(), TimeSpan.FromMilliseconds(200), CancellationToken.None);
        var lateAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        var timeout = await Check.ThrowsAsync<InvalidOperationException>(() => late, "UI javob bermadi: start muddati");
        Check.Eq(timeout.Message, "start_timeout", "sabab start_timeout");
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, lateAsk.Gen, "muddatdan keyin xizmat UI ga stop yuboradi (belgi qolmasin)");

        // Boshlanmagan (UI hali belgi chizmagan) sessiyani to'xtatish StopWait ni kutmaydi va start'ni bekor qiladi.
        var pending = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var pendingAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        var stopStarted = Environment.TickCount64;
        await ui.StopRecordingAsync(TimeSpan.FromSeconds(5));
        Check.True(Environment.TickCount64 - stopStarted < 1_000, "boshlanmagan yozuvni to'xtatish UI javobini kutmaydi");
        await Check.ThrowsAsync<OperationCanceledException>(() => pending, "kutilayotgan start to'xtatilganda bekor qilinadi");
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, pendingAsk.Gen, "UI ga stop baribir boradi");

        // Spool hali tayyor emas (papkalar tayyorlanmagan): yozuv boshlanmaydi, UI ga hech narsa ketmaydi.
        var noSpool = new PipeStudentUi { SpoolSource = () => null };
        var (srv, cli) = await PipeChecks.Pair();
        var noSpoolRun = noSpool.RunAsync(srv, CancellationToken.None);
        await PipeChecks.Send(cli, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(noSpool);
        var unavailable = await Check.ThrowsAsync<InvalidOperationException>(() => noSpool.StartRecordingAsync(Start(), TimeSpan.FromSeconds(1), CancellationToken.None), "spool yo'q: yozuv boshlanmaydi");
        Check.Eq(unavailable.Message, "spool_unavailable", "sabab spool_unavailable");
        await cli.DisposeAsync();
        await noSpoolRun.WaitAsync(TimeSpan.FromSeconds(5));
        await srv.DisposeAsync();

        // Bekor qilish (Recorder.Stop): stop yuboriladi.
        using var cancel = new CancellationTokenSource();
        var cancelled = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), cancel.Token);
        var cancelAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        await cancel.CancelAsync();
        await Check.ThrowsAsync<OperationCanceledException>(() => cancelled, "bekor qilingan start OperationCanceledException");
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, cancelAsk.Gen, "bekor qilishda UI ga stop boradi");

        // Yozish paytida UI xato berdi: Recorder xabardor (unsupported, qayta urinadi).
        var running = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var runAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = runAsk.Gen });
        await running.WaitAsync(TimeSpan.FromSeconds(5));
        await PipeChecks.Send(client, new RecordingFailedMessage { Gen = runAsk.Gen, Reason = "C:\\Users\\a\\secret frame.mp4" });
        await Wait(() => failures.Count == 1, "yozish paytidagi xato Recorder'ga yetdi");
        Check.Eq(failures[0], "error", "xato matni yo'l bo'lsa kod 'error' ga almashtiriladi");

        // Stop javobsiz: StopMargin dan keyin ham tugaydi (osilgan UI to'xtatishni ushlab turmaydi).
        var again = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var againAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = againAsk.Gen });
        await again.WaitAsync(TimeSpan.FromSeconds(5));
        var t = Environment.TickCount64;
        await ui.StopRecordingAsync(TimeSpan.FromMilliseconds(300));
        Check.True(Environment.TickCount64 - t is >= 250 and < 2_000, "UI to'xtatishga javob bermasa 300 ms dan keyin tugaydi");
        Check.Eq((await PipeChecks.Next<RecordingStopMessage>(client)).Gen, againAsk.Gen, "stop yuborilgan edi");

        // UI uzildi (jarayon o'ldi): yozuv Recorder'ga uzilgan deb xabar qilinadi.
        var last = ui.StartRecordingAsync(Start(), TimeSpan.FromSeconds(10), CancellationToken.None);
        var lastAsk = await PipeChecks.Next<RecordingStartMessage>(client);
        await PipeChecks.Send(client, new RecordingStartedMessage { Gen = lastAsk.Gen });
        await last.WaitAsync(TimeSpan.FromSeconds(5));
        failures.Clear();
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(failures.SequenceEqual(["ui_disconnected"]), "UI uzildi: yozuv ui_disconnected bilan to'xtadi");
        await server.DisposeAsync();
        Directory.Delete(root, true);
    }

    // D: / ProgramData tanlovi (portlar bilan): doimiy NTFS bo'lmasa yoki zanjir ishonchsiz bo'lsa ProgramData va sabab jurnalda.
    private static Task DirsAsync()
    {
        const string d = @"D:\NetSchool\yozuvlar";
        var calls = new List<string>();
        var logs = new List<string>();
        var onD = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, calls.Add, _ => throw new InvalidOperationException("ProgramData tegilmasligi kerak"), _ => { }, logs.Add);
        Check.True(onD is { OnDDrive: true } && onD.Spool == Path.Combine(d, "service", "spool") && onD.Archive == Path.Combine(d, "service", "archive") && onD.UploadTmp == Path.Combine(d, "service", "upload-tmp"),
            "D: doimiy NTFS: D:\\NetSchool\\yozuvlar\\service\\{spool,archive,upload-tmp}");
        Check.True(calls.Count == 4 && calls[0] == Path.Combine(d, "service") && logs.Count == 0, "papkalar ota-bola tartibida tayyorlandi");

        var local = new List<string>();
        var notFixed = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => false, _ => throw new InvalidOperationException("D: tegilmasligi kerak"), local.Add, _ => { }, logs.Add);
        var pd = Path.Combine(@"C:\ProgramData", "NetSchool", "service");
        Check.True(notFixed is { OnDDrive: false } && notFixed.Spool == Path.Combine(pd, "recordings", "spool") && local[0] == pd && local.Count == 5 && logs.Count == 0,
            "D: doimiy NTFS emas: ProgramData\\NetSchool\\service\\recordings\\..., sabab jurnalga yozilmaydi (xato emas)");

        local.Clear();
        var untrusted = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, _ => throw new UnauthorizedAccessException("ishonchsiz"), local.Add, _ => { }, logs.Add);
        Check.True(!untrusted.OnDDrive && untrusted.Root == Path.Combine(pd, "recordings") && logs.Count == 1 && logs[0] == "recording: D: folder unavailable, using ProgramData (UnauthorizedAccessException: ishonchsiz)",
            "D: zanjiri ishonchsiz yoki yaratilmadi: ProgramData va to'liq sabab jurnalda");

        var ioFail = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, _ => throw new IOException("disk"), _ => { }, _ => { }, logs.Add);
        Check.True(!ioFail.OnDDrive && logs.Count == 2, "D: yozib bo'lmasa (IOException) ham ProgramData");
        Check.Throws<InvalidOperationException>(() => RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, _ => throw new InvalidOperationException("kutilmagan"), _ => { }, _ => { }, logs.Add), "kutilmagan xato yutilmaydi");

        // Zanjir har yozish/arxivlash/tozalashdan oldin qayta tekshiriladi: D: da `ensureD` qayta chaqiriladi (ishonchsiz bo'lsa istisno), ProgramData'da `verifyLocal`.
        var recheck = new List<string>();
        var trusted = true;
        var live = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true, dir => { if (!trusted) throw new UnauthorizedAccessException("x"); recheck.Add(dir); }, _ => { }, _ => { }, logs.Add);
        recheck.Clear();
        live.Verify();
        Check.True(recheck.Count == 4 && recheck[0] == live.Root, "D: zanjiri har tekshiruvda to'liq qayta tekshiriladi (service, spool, archive, upload-tmp)");
        trusted = false;
        Check.Throws<UnauthorizedAccessException>(live.Verify, "D: keyinroq ishonchsiz bo'lib qolsa Verify istisno beradi (yozish to'xtaydi)");
        var localChecks = new List<string>();
        var local2 = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => false, _ => { }, _ => { }, localChecks.Add, logs.Add);
        local2.Verify();
        Check.Eq(localChecks.Count, 4, "ProgramData zanjiri ham Verify da tekshiriladi (yaratmasdan)");

        // Yozuv D: da: ProgramData'da oldin qolgan papkalar faqat tekshirilib beriladi (yaratilmaydi, chetga olinmaydi).
        var data = Directory.CreateTempSubdirectory("ns-old-disk-").FullName;
        var chain = new List<string>();
        string? distrusted = null;
        var moved = RecordingDirs.Resolve(data, d, _ => true, _ => { }, _ => throw new InvalidOperationException("ProgramData tayyorlanmasligi kerak"),
            dir => { chain.Add(dir); if (dir == distrusted) throw new UnauthorizedAccessException("x"); }, logs.Add);
        Check.True(moved.Leftovers!().Length == 0 && chain.Count == 0 && !Directory.EnumerateFileSystemEntries(data).Any(), "C: da eski yozuv yo'q: hech narsa tekshirilmaydi va yaratilmaydi");
        var oldRoot = Path.Combine(data, "NetSchool", "service", "recordings");
        string[] oldDirs = [Path.Combine(oldRoot, "spool"), Path.Combine(oldRoot, "archive"), Path.Combine(oldRoot, "upload-tmp")];
        foreach (var dir in oldDirs) Directory.CreateDirectory(dir);
        Check.True(moved.Leftovers().SequenceEqual(oldDirs), "yozuv D: ga o'tgan: C: dagi spool, arxiv va upload-tmp muddatli tozalashga beriladi");
        string[] levels = [Path.Combine(data, "NetSchool"), Path.Combine(data, "NetSchool", "service"), oldRoot, .. oldDirs];
        Check.True(chain.SequenceEqual(levels), "NetSchool dan boshlab har daraja tekshirildi");
        foreach (var level in levels)
        {
            distrusted = level;
            Check.Throws<UnauthorizedAccessException>(() => moved.Leftovers(), $"{Path.GetRelativePath(data, level)} ishonchsiz: SYSTEM eski papkaga tegmaydi");
        }
        Directory.Delete(data, true);
        Check.True(onD.Leftovers != null && notFixed.Leftovers == null && untrusted.Leftovers == null, "yozuv C: da: D: dagi papka (ishonchsiz bo'lishi mumkin) tozalashga berilmaydi");

        // Hajm ildizi DACL'i: ishonchsiz SID'ga ildizning o'ziga o'chirish/DACL/ega huquqi berilgan bo'lsa D: tanlanmaydi.
        const string students = "S-1-5-21-1-2-3-513", everyone = "S-1-1-0", system = "S-1-5-18", admins = "S-1-5-32-544";
        RootAce Ace(string sid, bool allow = true, bool root = true, bool del = false, bool dac = false, bool own = false) => new(sid, allow, root, del, dac, own);
        Check.True(!RecordingDirs.RootAllowsStudents([Ace(system, del: true, dac: true, own: true), Ace(admins, del: true, dac: true, own: true), Ace(students)]),
            "SYSTEM/Administrators to'liq, o'quvchiga faqat o'qish/yaratish: ildiz ishonchli");
        Check.True(!RecordingDirs.RootAllowsStudents([Ace(everyone, root: false, del: true, dac: true, own: true)]), "faqat bolalarga meros bo'ladigan (InheritOnly) to'liq huquq ildizga tegmaydi");
        Check.True(!RecordingDirs.RootAllowsStudents([Ace(everyone, allow: false, del: true)]), "Deny yozuvi hisobga olinmaydi");
        foreach (var (name, ace) in new (string, RootAce)[] { ("DELETE_CHILD", Ace(students, del: true)), ("WRITE_DAC", Ace(everyone, dac: true)), ("WRITE_OWNER", Ace(everyone, own: true)),
                     ("Everyone: Full control", Ace(everyone, del: true, dac: true, own: true)) })
            Check.True(RecordingDirs.RootAllowsStudents([Ace(admins), ace]), $"ildiz o'quvchiga {name} beradi: D: tanlanmaydi");
        var rejected = new List<string>();
        var viaRoot = RecordingDirs.Resolve(@"C:\ProgramData", d, _ => true,
            _ => { if (RecordingDirs.RootAllowsStudents([Ace(everyone, del: true)])) throw new UnauthorizedAccessException("ildiz"); }, _ => { }, _ => { }, rejected.Add);
        Check.True(!viaRoot.OnDDrive && rejected.Single() == "recording: D: folder unavailable, using ProgramData (UnauthorizedAccessException: ildiz)", "ishonchsiz ildiz: ProgramData va sabab jurnalda");
        return Task.CompletedTask;
    }
}
