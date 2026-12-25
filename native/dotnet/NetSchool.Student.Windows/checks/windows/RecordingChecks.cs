using System.Runtime.Versioning;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--recording`: xizmat `recording` yuboradi, UI belgi chizadi (haqiqiy oyna), tasdiqlaydi, kadr oladi (soxta oluvchi va kodlovchi), MP4 bo'lagini
// quvurga beradi. Hodisalar jurnali: belgining `Paint` i birinchi kadrdan oldin, belgi yo'qolsa keyingi kadr so'ralmaydi, muddat tugasa,
// secure desktop, quvur uzilishi. Haqiqiy GDI oluvchi (Xvfb/Wine) va, imkon bo'lsa, haqiqiy H.264 kodlovchi alohida.
internal static class RecordingChecks
{
    private static readonly byte[] Sps = [0x67, 0x42, 0xC0, 0x1F, 0xDA, 0x01, 0x40, 0x16, 0xE8, 0x40];
    private static readonly byte[] Pps = [0x68, 0xCE, 0x3C, 0x80];

    private sealed class Events
    {
        private readonly List<string> _items = [];
        public void Add(string item) { lock (_items) _items.Add(item); }
        public List<string> All { get { lock (_items) return [.. _items]; } }
        public int Count(string item) => All.Count(i => i == item);
        public int IndexOf(string item) => All.IndexOf(item);
    }

    private sealed class FakeGrabber(Events events, Func<int, GrabResult> script) : IFrameGrabber
    {
        private int _n;
        public int Calls => Volatile.Read(ref _n);

        public GrabResult Grab(FrameUse use)
        {
            var index = Interlocked.Increment(ref _n);
            events.Add("grab");
            var result = script(index);
            if (result == GrabResult.Frame) use(new byte[16], 16);
            return result;
        }

        public void Dispose() { }
    }

    private sealed class FakeEncoder(Events events) : IVideoEncoder
    {
        private int _n;
        public static int Encoded;

        public void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)
        {
            Interlocked.Increment(ref Encoded);
            events.Add("encode");
            byte[] nal = _n++ == 0 ? [0, 0, 0, 1, .. Sps, 0, 0, 0, 1, .. Pps, 0, 0, 0, 1, 0x65, 0x88, 0x84, 1, 2, 3, 4] : [0, 0, 0, 1, 0x41, 0x9A, 5, 6, 7];
            emit(nal);
        }

        public void Drain(Action<byte[]> emit) { }
        public void Dispose() { }
    }

    internal static int Run()
    {
        var service = new FakeService();
        var events = new Events();
        FakeGrabber? grabber = null;
        RecordingIndicator? indicator = null;
        Func<int, GrabResult> script = _ => GrabResult.Frame;
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false, recordingPorts: link => new RecordingPorts(
            () =>
            {
                indicator = new RecordingIndicator(Strings.Uzbek);
                indicator.Painted += () => { if (events.Count("paint") == 0 || events.All[^1] != "paint") events.Add("paint"); };
                return indicator;
            },
            _ => grabber = new FakeGrabber(events, n => script(n)),
            _ => new FakeEncoder(events),
            async (message, bytes) =>
            {
                events.Add(message switch
                {
                    RecordingStartedMessage => "send:started",
                    RecordingSegmentMessage => "send:segment",
                    RecordingFailedMessage f => $"send:failed:{f.Reason}",
                    RecordingStoppedMessage => "send:stopped",
                    _ => "send:other",
                });
                return await link.SendCurrentAsync(message, bytes);
            },
            () => 1280), recordingLog: message => events.Add($"log:{message}"));
        return CheckKit.Run(app, async () =>
        {
            try
            {
                await service.NextAsync<HelloMessage>("UI hello yubordi");
                await Pipeline(service, events, () => grabber!, () => indicator!, s => script = s);
                await Gdi();
                await Topmost(() => new RecordingIndicator(Strings.Uzbek));
                LegacyCleanup();
                DisposeOnce();
                RealEncoder();
            }
            catch (Exception)
            {
                // Xato bo'lsa hodisalar jurnali (xotirada yig'ilgan, vaqtni buzmaydi) chiqariladi.
                Console.Error.WriteLine(string.Join('\n', events.All.TakeLast(60)));
                throw;
            }
            finally { await service.DisposeAsync(); }
        });
    }

    private static RecordingStartMessage Start(long gen, int segmentSeconds = 1, int fps = 10, int leaseMs = 20_000) =>
        new() { Gen = gen, SegmentSeconds = segmentSeconds, Fps = fps, MaxWidth = 1280, BitrateKbps = 600, LeaseMs = leaseMs };

    private static async Task Pipeline(FakeService service, Events events, Func<FakeGrabber> grabber, Func<RecordingIndicator> indicator, Action<Func<int, GrabResult>> script)
    {
        // 1) Belgi chiziladi va tasdiqlanadi, shundan keyin `recordingStarted` va birinchi kadr.
        await service.SendAsync(Start(1, fps: 2));
        await service.NextAsync<RecordingStartedMessage>("UI belgi chizilganini tasdiqladi (recordingStarted)");
        var (segment, bytes) = await service.NextFrameAsync<RecordingSegmentMessage>("1 s lik MP4 bo'lagi quvurga keldi", 15);
        var all = events.All;
        var paint = all.IndexOf("paint");
        var started = all.IndexOf("send:started");
        var firstGrab = all.IndexOf("grab");
        CheckKit.Require(paint >= 0 && started > paint && firstGrab > started, $"belgi chizildi (Paint), keyin recordingStarted, keyin birinchi kadr ({paint} < {started} < {firstGrab})");
        CheckKit.Require(segment.Gen == 1 && bytes.Length > 100 && RecordingSpool.IsVideo(bytes) && segment.Bytes == bytes.Length, $"bo'lak shu gen bilan, MP4 baytlari ({bytes.Length} bayt)");
        CheckKit.Require(Math.Abs(segment.StartedAt - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) < 20_000 && segment.DurationMs is >= 500 and <= 2_500, $"bo'lak vaqti: startedAt hozirga yaqin, davomiylik ~1 s ({segment.DurationMs} ms)");
        var (following, _) = await service.NextFrameAsync<RecordingSegmentMessage>("keyingi bo'lak", 15);
        var gap = following.StartedAt - segment.StartedAt - segment.DurationMs;
        CheckKit.Require(gap is > -100 and < 250, $"bo'laklar orasida vaqt yo'qolmaydi: 2 fps da 0,5 s lik kadr oralig'i tushib qolmaydi ({gap} ms)");
        CheckKit.Require(indicator().Visible && indicator().Bounds.Right <= Screen.PrimaryScreen!.WorkingArea.Right && indicator().Top == Screen.PrimaryScreen.WorkingArea.Top, "belgi yuqori burchakda ko'rinadi");
        var style = (CreateParams)typeof(Control).GetProperty("CreateParams", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(indicator())!;
        CheckKit.Require((style.ExStyle & 0x0800_0000) != 0 && (style.ExStyle & 0x80) != 0, "belgi fokus olmaydi va vazifalar panelida yo'q (WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW)");

        // 1b) Belgi boshqa eng ustki oyna ostida qolsa: har kadrda eng ustki holat qayta qo'yiladi (fokus olmasdan), tiklab bo'lmasa ko'rinmaydi deb hisoblanadi.
        var topIndicator = indicator();
        SetWindowPos(topIndicator.Handle, -2 /* HWND_NOTOPMOST */, 0, 0, 0, 0, 0x2 | 0x1 | 0x10);
        CheckKit.Require(!RecordingIndicator.IsTopmost(topIndicator.Handle), "sinov: belgi eng ustki holatdan tushirildi");
        CheckKit.Require(await Task.Run(() => ((IRecordingIndicator)topIndicator).IsShownNow()) && RecordingIndicator.IsTopmost(topIndicator.Handle), "keyingi kadr tekshiruvi belgini eng ustki holatga qaytaradi");

        // 2) To'xtatish: oxirgi bo'lak, `recordingStopped`, belgi yopiladi, keyingi kadr yo'q.
        var pic = indicator();
        await service.SendAsync(new RecordingStopMessage { Gen = 1 });
        await service.NextAsync<RecordingStoppedMessage>("UI to'xtaganini tasdiqladi (recordingStopped)");
        await CheckKit.Until(() => pic.IsDisposed, "to'xtatilgach belgi yopildi");
        var grabs = grabber().Calls;
        await Task.Delay(500);
        CheckKit.Equal(grabber().Calls, grabs, "to'xtatilgandan keyin kadr so'ralmaydi");
        service.Drain();

        // 3) Belgi yashirildi: keyingi kadr so'ralmaydi, olingan kadrlar bo'lakka yopiladi, sabab indicator_hidden.
        var grabs2 = events.Count("grab");
        await service.SendAsync(Start(2, segmentSeconds: 60));
        await service.NextAsync<RecordingStartedMessage>("2-sessiya: belgi tasdiqlandi");
        await CheckKit.Until(() => events.Count("grab") >= grabs2 + 3, "2-sessiya: kadrlar olinmoqda");
        indicator().Hide();
        var (partial, partialBytes) = await service.NextFrameAsync<RecordingSegmentMessage>("belgi yo'qolguncha olingan kadrlar bo'lakka yopildi", 5);
        CheckKit.Require(partial.Gen == 2 && RecordingSpool.IsVideo(partialBytes), "uzilishdan oldingi bo'lak yuborildi (belgi ostida olingan kadrlar)");
        var failed = await service.NextAsync<RecordingFailedMessage>("belgi yashirildi: recordingFailed");
        CheckKit.Equal(failed.Reason, "indicator_hidden", "sabab indicator_hidden");
        CheckKit.Require(failed.Gen == 2, "recordingFailed shu gen bilan");
        var afterHide = grabber().Calls;
        await Task.Delay(600);
        CheckKit.Equal(grabber().Calls, afterHide, "belgi yo'qolgach keyingi kadr so'ralmaydi");
        service.Drain();

        // 4) Belgi yopildi (foydalanuvchi): xuddi shunday.
        var grabs3 = events.Count("grab");
        await service.SendAsync(Start(3));
        await service.NextAsync<RecordingStartedMessage>("3-sessiya: belgi tasdiqlandi");
        await CheckKit.Until(() => events.Count("grab") >= grabs3 + 2, "3-sessiya: kadrlar olinmoqda");
        indicator().Close();
        CheckKit.Equal((await service.NextAsync<RecordingFailedMessage>("belgi yopildi: recordingFailed")).Reason, "indicator_hidden", "belgi yopilsa ham indicator_hidden");
        service.Drain();

        // 5) Ruxsat muddati: UI o'zi to'xtaydi (xizmat yo'q bo'lsa ham).
        await service.SendAsync(Start(4, leaseMs: 900));
        await service.NextAsync<RecordingStartedMessage>("4-sessiya: belgi tasdiqlandi");
        var lease = await service.NextAsync<RecordingFailedMessage>("ruxsat muddati tugadi: recordingFailed", 5);
        CheckKit.Equal(lease.Reason, "lease_expired", "ruxsat muddati tugagach UI to'xtaydi (lease_expired)");
        var expired = grabber().Calls;
        await Task.Delay(400);
        CheckKit.Equal(grabber().Calls, expired, "muddatdan keyin kadr yo'q");
        service.Drain();

        // 5b) Ruxsat yangilanadi: 900 ms lik muddat xizmat har ~400 ms da yangilab turganda 3 s dan oshib ham tugamaydi; yangilash to'xtasa muddat tugaydi.
        var expiredBefore = events.Count("send:failed:lease_expired");
        await service.SendAsync(Start(8, leaseMs: 900));
        await service.NextAsync<RecordingStartedMessage>("8-sessiya: belgi tasdiqlandi");
        var renewing = Task.Run(async () =>
        {
            for (var i = 0; i < 8; i++)
            {
                await Task.Delay(400);
                await service.SendAsync(new RecordingLeaseMessage { Gen = 8, LeaseMs = 900 });
            }
        });
        await renewing;
        CheckKit.Equal(events.Count("send:failed:lease_expired"), expiredBefore, "ruxsat yangilab turilganda muddat tugamadi (3,2 s > 900 ms)");
        CheckKit.Require(grabber().Calls >= 20, $"yangilangan ruxsatda kadr olish davom etdi ({grabber().Calls} kadr)");
        var renewedExpiry = await service.NextAsync<RecordingFailedMessage>("yangilash to'xtadi: muddat tugadi", 5);
        CheckKit.Equal(renewedExpiry.Reason, "lease_expired", "yangilash to'xtagach UI o'zi to'xtaydi (lease_expired)");
        service.Drain();

        // 6) Secure desktop (UAC, Win+L): olish to'xtaydi.
        script(n => n >= 3 ? GrabResult.SecureDesktop : GrabResult.Frame);
        await service.SendAsync(Start(5));
        await service.NextAsync<RecordingStartedMessage>("5-sessiya: belgi tasdiqlandi");
        CheckKit.Equal((await service.NextAsync<RecordingFailedMessage>("secure desktop: recordingFailed", 8)).Reason, "desktop_secure", "secure desktop: desktop_secure");
        service.Drain();

        // 7) Qora kadrlar kodlanmaydi va yuborilmaydi.
        var encodedBefore = FakeEncoder.Encoded;
        script(n => n <= 4 ? GrabResult.Blank : GrabResult.Frame);
        await service.SendAsync(Start(6, segmentSeconds: 60));
        await service.NextAsync<RecordingStartedMessage>("6-sessiya: belgi tasdiqlandi");
        await CheckKit.Until(() => grabber().Calls >= 7 && FakeEncoder.Encoded - encodedBefore >= 3, "6-sessiya: 4 ta qora va kadrlar");
        await service.SendAsync(new RecordingStopMessage { Gen = 6 });
        var (last, lastBytes) = await service.NextFrameAsync<RecordingSegmentMessage>("to'xtatilganda oxirgi bo'lak yuboriladi", 5);
        CheckKit.Require(last.Gen == 6 && RecordingSpool.IsVideo(lastBytes), "oxirgi (qisqa) bo'lak MP4");
        await service.NextAsync<RecordingStoppedMessage>("6-sessiya to'xtadi");
        CheckKit.Equal(FakeEncoder.Encoded - encodedBefore, grabber().Calls - 4, "qora kadrlar kodlovchiga berilmaydi (faqat qora bo'lmagan kadrlar kodlandi)");
        service.Drain();
        script(_ => GrabResult.Frame);

        // 8) Quvur uzildi: yozuv va belgi darhol to'xtaydi (xizmat ruxsatni yangilay olmaydi).
        var grabs7 = events.Count("grab");
        await service.SendAsync(Start(7, segmentSeconds: 60));
        await service.NextAsync<RecordingStartedMessage>("7-sessiya: belgi tasdiqlandi");
        var live = indicator();
        await CheckKit.Until(() => events.Count("grab") >= grabs7 + 2, "7-sessiya: kadrlar olinmoqda");
        service.Drop();
        await CheckKit.Until(() => live.IsDisposed, "quvur uzildi: belgi yopildi");
        var dropped = grabber().Calls;
        await Task.Delay(500);
        CheckKit.Equal(grabber().Calls, dropped, "quvur uzilgach kadr so'ralmaydi");
        await service.NextAsync<HelloMessage>("UI qayta ulandi", 15);
        CheckKit.Require(Application.OpenForms.OfType<RecordingIndicator>().All(f => f.IsDisposed), "qayta ulanganda ham eski belgi qolmadi");
    }

    // Haqiqiy GDI oluvchi (Xvfb/Wine yoki Windows): profil o'lchami, nisbat, qora hoshiya, qora kadr, kirish ish stoli o'zgarishi.
    private static async Task Gdi()
    {
        var screen = SystemInformation.PrimaryMonitorSize;
        using var wall = new Form
        {
            FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(Point.Empty, screen),
            TopMost = true, ShowInTaskbar = false, BackColor = Color.FromArgb(200, 40, 40),
        };
        wall.Show();
        await Task.Delay(700);
        var saved = ScreenCapture.InputDesktopIsDefault;
        try
        {
            var profile = RecordingProfile.P720;
            using var grabber = new GdiFrameGrabber(profile);
            (byte B, byte G, byte R)? center = null, corner = null;
            var result = await Task.Run(() => grabber.Grab((bgra, stride) =>
            {
                var fit = profile.Fit(screen.Width, screen.Height);
                int middle = (profile.Height / 2) * stride + (profile.Width / 2) * 4, edge = 2 * stride + Math.Max(0, fit.X - 4) * 4;
                center = (bgra[middle], bgra[middle + 1], bgra[middle + 2]);
                corner = (bgra[edge], bgra[edge + 1], bgra[edge + 2]);
                CheckKit.Require(stride >= profile.Width * 4 && bgra.Length >= stride * (profile.Height - 1) + profile.Width * 4, "kadr profil o'lchamida (BGRA)");
            }));
            CheckKit.Equal(result, GrabResult.Frame, "haqiqiy olish: kadr");
            CheckKit.Require(center is { } c && Math.Abs(c.R - 200) <= 24 && Math.Abs(c.G - 40) <= 24 && Math.Abs(c.B - 40) <= 24, $"markaz pikseli oyna rangida ({center})");
            var fit = profile.Fit(screen.Width, screen.Height);
            if (fit.X > 8) CheckKit.Require(corner is { } k && k.R <= 8 && k.G <= 8 && k.B <= 8, $"nisbat saqlandi, hoshiya qora ({fit.Width}x{fit.Height} qutida, X={fit.X})");
            else CheckKit.Ok("ekran 16:9: qora hoshiya yo'q");

            // Olishdan keyin kirish ish stoli o'zgardi (UAC/Win+L poygasi): kadr tashlanadi.
            var calls = 0;
            ScreenCapture.InputDesktopIsDefault = () => calls++ == 0;
            var used = false;
            CheckKit.Equal(await Task.Run(() => grabber.Grab((_, _) => used = true)), GrabResult.SecureDesktop, "olish paytida secure desktop ochildi: SecureDesktop");
            CheckKit.Require(!used, "olishdan keyin desktop o'zgargan kadr ishlatilmaydi");
            ScreenCapture.InputDesktopIsDefault = () => false;
            CheckKit.Equal(await Task.Run(() => grabber.Grab((_, _) => used = true)), GrabResult.SecureDesktop, "olishdan oldin secure desktop: SecureDesktop");
            ScreenCapture.InputDesktopIsDefault = saved;

            // Miniatura ham xuddi shu yo'ldan: olishdan keyingi o'zgarish kadrni tashlaydi.
            calls = 0;
            ScreenCapture.InputDesktopIsDefault = () => calls++ == 0;
            CheckKit.Require(await Task.Run(() => ScreenCapture.Jpeg(320)) == null, "miniatura: olishdan keyin desktop o'zgardi: kadr yo'q");
            ScreenCapture.InputDesktopIsDefault = saved;

            // Qora ekran: yozilmaydi va yuborilmaydi (qulflangan seans, himoyalangan oyna).
            wall.BackColor = Color.Black;
            wall.Refresh();
            await Task.Delay(500);
            CheckKit.Equal(await Task.Run(() => grabber.Grab((_, _) => used = true)), GrabResult.Blank, "qora ekran: Blank");
            CheckKit.Require(await Task.Run(() => ScreenCapture.Jpeg(320)) == null, "qora ekran: miniatura kadri yo'q");
            wall.BackColor = Color.White;
            wall.Refresh();
            await Task.Delay(500);
            CheckKit.Equal(await Task.Run(() => grabber.Grab((_, _) => { })), GrabResult.Frame, "bir xil oq ekran haqiqiy kadr (faqat qora tashlanadi)");
        }
        finally { ScreenCapture.InputDesktopIsDefault = saved; wall.Close(); }
    }

    // Kodlovchini tozalash ikki marta chaqirilsa ham bir marta bajariladi (bo'lak yopilganda va to'xtatishda).
    private static void DisposeOnce()
    {
        var calls = 0;
        var once = new NetSchool.Student.Windows.DisposeOnce(() => calls++);
        once.Dispose();
        once.Dispose();
        CheckKit.Equal(calls, 1, "tozalash ikki marta chaqirilsa ham bir marta bajariladi");
    }

    // Belgining eng ustki holati: har kadrda kutmasdan qayta qo'yish yuboriladi; bayroq yo'qolsa kutiladi va tiklanmasa yoki UI ip javob bermasa ko'rinmaydi.
    // `IsTopmost` uslub bitini tekshiradi, boshqa oyna bilan z-tartib bo'yicha to'silishini emas (fizik qator).
    private static async Task Topmost(Func<RecordingIndicator> factory)
    {
        using var indicator = factory();
        CheckKit.Require(await indicator.ShowAsync(CancellationToken.None), "sinov belgisi chizildi");
        var shown = (IRecordingIndicator)indicator;
        var before = indicator.Reasserts;
        for (var i = 0; i < 5; i++) CheckKit.Require(await Task.Run(shown.IsShownNow), $"eng ustki belgi ko'rinadi (kadr {i + 1})");
        await CheckKit.Until(() => indicator.Reasserts >= before + 5, "har kadrda qayta qo'yish kutilmasdan yuboriladi (5 kadr: 5 ta, bayroq yo'qolmagan)");

        // Bayroq yo'qolgan va tiklanmaydi (boshqa dastur qayta tushirib turadi): topmost_lost.
        indicator.TopmostProbe = _ => false;
        CheckKit.Require(!await Task.Run(shown.IsShownNow) && indicator.LastReason == "topmost_lost", $"bayroq tiklanmasa ko'rinmaydi (sabab {indicator.LastReason})");

        // UI ip band (javob bermaydi): kutish muddatida qayta qo'yish bajarilmaydi: topmost_timeout.
        indicator.TopmostWait = TimeSpan.FromMilliseconds(80);
        var check = Task.Run(shown.IsShownNow);
        Thread.Sleep(400); // UI ipini ataylab band qilamiz
        CheckKit.Require(!await check && indicator.LastReason == "topmost_timeout", $"UI ip javob bermasa ko'rinmaydi (sabab {indicator.LastReason})");

        // Tiklanadigan holat: bayroq yo'q, qayta qo'yishdan keyin paydo bo'ladi.
        var probes = 0;
        indicator.TopmostWait = TimeSpan.FromMilliseconds(500);
        indicator.TopmostProbe = _ => ++probes > 1;
        CheckKit.Require(await Task.Run(shown.IsShownNow), "bayroq yo'qolib, qayta qo'yishdan keyin tiklansa ko'rinadi");
        shown.Close();
    }

    // Eski Companion papkalari faqat o'quvchi sessiyasidagi UI da, o'quvchining o'z profilida tozalanadi (xizmat ularga tegmaydi).
    private static void LegacyCleanup()
    {
        var roaming = Directory.CreateTempSubdirectory("ns-roaming-").FullName;
        var root = Path.Combine(roaming, "netschool-companion");
        var archive = Directory.CreateDirectory(Path.Combine(root, "recordings-archive")).FullName;
        var spool = Directory.CreateDirectory(Path.Combine(root, "recordings-spool")).FullName;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        string Seg(string dir, long age, string ext = "webm") => Path.Combine(dir, $"{now - age}_{(now - age) / 1000}_1000_1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5.{ext}");
        const long Day = 86_400_000;
        var oldArchive = Seg(archive, 9 * Day);
        var youngArchive = Seg(archive, Day);
        var oldSpool = Seg(spool, 8 * Day);
        var youngSpool = Seg(spool, 60_000);
        var foreign = Path.Combine(archive, "notes.txt");
        foreach (var path in new[] { oldArchive, youngArchive, oldSpool, youngSpool, foreign }) File.WriteAllText(path, "x");
        CheckKit.Equal(LegacyRecordingCleanup.Run(roaming, now), 2, "UI o'z profilidagi 7 kundan eski eski bo'laklarni o'chirdi (arxiv va spool)");
        CheckKit.Require(!File.Exists(oldArchive) && !File.Exists(oldSpool) && File.Exists(youngArchive) && File.Exists(youngSpool) && File.Exists(foreign), "yosh bo'laklar va begona fayl qoldi");
        CheckKit.Equal(LegacyRecordingCleanup.Run(Path.Combine(roaming, "yo'q"), now), 0, "papka yo'q: xato yo'q");
        Directory.Delete(roaming, true);
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", ExactSpelling = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    // Haqiqiy H.264 kodlovchi -> MP4: Media Foundation H.264 MFT bo'lsa (Windows). Wine'da (GStreamer'siz) bo'lmasligi mumkin: SKIP, fizik qatorda.
    [SupportedOSPlatform("windows")]
    private static void RealEncoder()
    {
        try
        {
            var profile = RecordingProfile.P720;
            using var encoder = new H264VideoEncoder(profile);
            var writer = new Mp4SegmentWriter(profile.Width, profile.Height);
            var pixels = new byte[profile.Width * profile.Height * 4];
            var times = new Queue<long>();
            for (var i = 0; i < 4; i++)
            {
                Array.Fill(pixels, (byte)(40 * i + 20));
                times.Enqueue(i * 500L);
                encoder.Encode(pixels, profile.Width * 4, unit => writer.Add(unit, times.Dequeue()));
            }
            encoder.Drain(unit => writer.Add(unit, times.Dequeue()));
            var mp4 = writer.Finish(2_000);
            CheckKit.Require(writer.Samples == 4 && RecordingSpool.IsVideo(mp4) && mp4.Length > 500, $"haqiqiy H.264 kodlovchi -> MP4: 4 kadr, {mp4.Length} bayt");
        }
        catch (Exception e) when (e is not InvalidOperationException)
        {
            Console.WriteLine($"SKIP haqiqiy H.264 kodlovchi bu muhitda ishlamadi ({e.GetType().Name}): fizik Windows qatori");
        }
    }
}
