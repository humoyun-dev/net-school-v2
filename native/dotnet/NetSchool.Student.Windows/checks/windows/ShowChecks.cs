using System.Runtime.InteropServices;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Media.Windows;
using NetSchool.Student.Windows;

// `--show`: xizmat `show` yuboradi, UI haqiqiy oyna (ko'ruvchi, belgi) ochadi; media va kodlash o'rniga soxta portlar. Tekshiruvlar: oyna butun ekranda va
// yopib bo'lmaydi, 12 s o'rniga qisqa muddat bilan tasdiq, eski id xabari yangi oynani yopmaydi, dars qulfi va Windows sessiyasi qulfi (jazosiz,
// keyin qaytadi), quvur uzilishi, kadr kelmasligi, yaroqsiz ruxsat, media xatosi `showFailed`, taqdimotda belgi chizilgandan keyingina uzatish,
// "yozib olinmoqda" va "sinfga ko'rsatilmoqda" belgilari bir-birini yopmasligi. Haqiqiy Go jarayoni va H.264: WatchPipeCheck, `--present`.
internal static class ShowChecks
{
    private static readonly Guid A = Guid.Parse("a0000000-0000-4000-8000-00000000000a");
    private static readonly Guid B = Guid.Parse("b0000000-0000-4000-8000-00000000000b");
    private static readonly Guid Lesson = Guid.Parse("951703e5-9b47-454c-b41f-01a5a1d0551b");
    private const string Origin = "https://hub.school.lan:8443", Url = "wss://hub.school.lan:8443";
    // Windows sessiyasi holati o'rnida (Wine'da qulf yo'q): `SessionState.Usable` shundan o'qiydi.
    private static volatile bool usable = true;

    private sealed class Probe
    {
        private readonly List<string> events = [];
        private readonly List<(MediaGrant Grant, CancellationToken Token)> watches = [], presents = [];
        public PresentIndicator? Indicator;
        public volatile bool FailWatch, SilentWatch, FailPresent;
        public volatile Exception? Fault;
        // Ketayotgan uzatishni sinov istalgan paytda uzadi.
        public volatile TaskCompletionSource PresentBroken = new();

        // Portlar pool oqimlaridan yoziladi: o'qish nusxadan.
        public List<(MediaGrant Grant, CancellationToken Token)> Watches { get { lock (events) return [.. watches]; } }
        public List<(MediaGrant Grant, CancellationToken Token)> Presents { get { lock (events) return [.. presents]; } }
        public void AddWatch(MediaGrant grant, CancellationToken token) { lock (events) watches.Add((grant, token)); }
        public void AddPresent(MediaGrant grant, CancellationToken token) { lock (events) presents.Add((grant, token)); }
        public void Add(string item) { lock (events) events.Add(item); }
        public List<string> Events { get { lock (events) return [.. events]; } }
    }

    private static ShowOpenMessage Open(Guid id, ShowRole role = ShowRole.Watch, string? url = null) =>
        new() { ShowId = id, Role = role, Origin = Origin, Url = url ?? Url, Token = "tok-" + id.ToString()[..1] };

    private static StatusMessage Status(bool locked) => new()
    {
        Status = new AgentStatus(HubState.Online, null, Lesson, new OverlayView(locked, null, Lesson), locked ? 60_000 : 0, Enforcement.Soft, null, "off", "off"),
    };

    private static WatchWindow? Viewer() => Application.OpenForms.OfType<WatchWindow>().FirstOrDefault(w => !w.IsDisposed);
    private static PresentIndicator? Badge() => Application.OpenForms.OfType<PresentIndicator>().FirstOrDefault(w => !w.IsDisposed);

    internal static int Run()
    {
        ShowViewer.ConfirmTimeout = TimeSpan.FromSeconds(2);
        WatchFrames.SilenceLimit = TimeSpan.FromSeconds(2);
        var service = new FakeService();
        var probe = new Probe();
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false, showPorts: link => new ShowPorts(
            frames => new WatchWindow(frames, Strings.Uzbek),
            () =>
            {
                probe.Indicator = new PresentIndicator(Strings.Uzbek);
                probe.Indicator.Painted += () => probe.Add("paint");
                return probe.Indicator;
            },
            async (grant, present, note, token) =>
            {
                probe.AddWatch(grant, token);
                if (probe.FailWatch) throw new IOException("media tugadi");
                if (probe.Fault is { } fault)
                {
                    note("in=3 held=1");
                    throw fault;
                }
                try
                {
                    // Kadrlar kelib turadi (har 0,2 s); `SilentWatch` da hech qachon.
                    while (true)
                    {
                        if (!probe.SilentWatch) present(16, 9, new byte[16 * 9 * 4]);
                        else note("in=9 held=9");
                        await Task.Delay(200, token);
                    }
                }
                catch (OperationCanceledException) { }
            },
            async (grant, indicator, token) =>
            {
                // Avval hodisa, keyin ro'yxat: sinov ro'yxat soniga qarab hodisalarni o'qiydi.
                probe.Add(indicator.IsShownNow() ? "present:badge-visible" : "present:badge-missing");
                probe.AddPresent(grant, token);
                if (probe.FailPresent) throw new IOException("kodlovchi xato");
                var broken = probe.PresentBroken = new TaskCompletionSource();
                try { await await Task.WhenAny(Task.Delay(Timeout.Infinite, token), broken.Task); }
                catch (OperationCanceledException) { }
            },
            link.SendCurrentAsync,
            key => probe.Add("notice:" + key)));
        return CheckKit.Run(app, async () =>
        {
            try
            {
                await service.NextAsync<HelloMessage>("UI hello yubordi");
                await Watching(service, probe);
                await Lock(service, probe);
                await SessionLock(service, probe);
                await Failures(service, probe);
                await Presenting(service, probe);
                await BadgesStayOnTop(service, probe);
                await Disconnect(service, probe);
            }
            finally { await service.DisposeAsync(); }
        });
    }

    // Oyna ochilishi va (media/uzatish) porti ishga tushishi alohida: port pool oqimida boshlanadi, sinov ikkalasini ham kutadi.
    private static async Task Opened(FakeService service, Probe probe, ShowOpenMessage open, string what)
    {
        var started = open.Role == ShowRole.Watch ? probe.Watches.Count : probe.Presents.Count;
        await service.SendAsync(open);
        await CheckKit.Until(() => open.Role == ShowRole.Watch ? Viewer() != null : Badge() != null, what);
        await CheckKit.Until(() => (open.Role == ShowRole.Watch ? probe.Watches.Count : probe.Presents.Count) > started, $"{what}: media/uzatish porti ishga tushdi");
    }

    private static async Task Watching(FakeService service, Probe probe)
    {
        await Opened(service, probe, Open(A), "o'qituvchi ekrani oynasi ochildi");
        var window = Viewer()!;
        var (grant, token) = probe.Watches[^1];
        CheckKit.Require(grant.ShowId == A && grant.Role == "watch" && grant.Origin == Origin && grant.Url == Url && grant.Token == "tok-a" && grant.Fps == 15,
            "media jarayoniga xizmat bergan ruxsat (id, rol, origin, wss manzil, token) beriladi");
        CheckKit.Require(window.Bounds == Screen.PrimaryScreen!.Bounds && window.TopMost && window.FormBorderStyle == FormBorderStyle.None && !window.ShowInTaskbar,
            "oyna asosiy displeyni to'liq qoplaydi, eng ustda, chegarasiz");

        // O'quvchi uni yopa olmaydi.
        SendMessageW(window.Handle, 0x0010, 0, 0);
        SendMessageW(window.Handle, 0x0112, 0xF060, 0);
        SendMessageW(window.Handle, 0x0112, 0xF020, 0);
        window.Close();
        var key = Message.Create(window.Handle, 0x0100, (nint)Keys.Escape, 0);
        window.PreProcessMessage(ref key);
        await Task.Delay(300);
        CheckKit.Require(!window.IsDisposed && window.Visible && !token.IsCancellationRequested, "yopish urinishlari (WM_CLOSE, Alt+F4, kichraytirish, Close, Esc) oynani yopmaydi");

        // Xizmat tasdig'i muddatni yangilaydi: 2 s dan uzoq, har 0,5 s da tasdiq bilan oyna turadi.
        for (var i = 0; i < 6; i++)
        {
            await service.SendAsync(new ShowConfirmMessage { ShowId = A });
            await Task.Delay(500);
        }
        CheckKit.Require(!window.IsDisposed && !token.IsCancellationRequested, "tasdiqlar kelib turganda oyna 2 s dan keyin ham ochiq");
        // Begona id tasdig'i muddatni yangilamaydi.
        service.Drain();
        for (var i = 0; i < 6; i++)
        {
            await service.SendAsync(new ShowConfirmMessage { ShowId = B });
            await Task.Delay(500);
        }
        var timedOut = await service.NextAsync<ShowFailedMessage>("12 s (sinovda 2 s) tasdiq kelmadi: showFailed", 8);
        CheckKit.Require(timedOut.ShowId == A && timedOut.Reason == "confirm_timeout" && token.IsCancellationRequested && Viewer() == null,
            "tasdiq kelmasa oyna yopiladi va xizmatga showFailed{id, confirm_timeout} ketadi (begona id tasdig'i hisobga olinmaydi)");

        // Eski id ning `showClose` i yangi oynaga ta'sir qilmaydi; to'g'risi sokin yopadi (showFailed yo'q).
        await Opened(service, probe, Open(A), "ko'rsatuv A qayta ochildi");
        await service.SendAsync(Open(B));
        await CheckKit.Until(() => probe.Watches.Count >= 3 && Viewer() != null, "ko'rsatuv B oynasi ochildi");
        CheckKit.Require(probe.Watches[^2].Token.IsCancellationRequested && !probe.Watches[^1].Token.IsCancellationRequested && Application.OpenForms.OfType<WatchWindow>().Count(w => !w.IsDisposed) == 1,
            "boshqa id bilan `show` eski oynani almashtiradi (eskisining media jarayoni to'xtaydi)");
        await service.SendAsync(new ShowCloseMessage { ShowId = A });
        await Task.Delay(400);
        CheckKit.Require(Viewer() != null && !probe.Watches[^1].Token.IsCancellationRequested, "eski ko'rsatuv id sining showClose i yangi oynani yopmaydi");
        service.Drain();
        await service.SendAsync(new ShowCloseMessage { ShowId = B });
        await CheckKit.Until(() => Viewer() == null && probe.Watches[^1].Token.IsCancellationRequested, "xizmat showClose yubordi: oyna yopildi");
        await Task.Delay(400);
        CheckKit.Require(!service.HasQueued, "xizmat yopgan oyna showFailed yubormaydi");
    }

    private static async Task Lock(FakeService service, Probe probe)
    {
        await Opened(service, probe, Open(A), "lock sinovi: oyna ochildi");
        await service.SendAsync(Status(locked: true));
        await CheckKit.Until(() => Viewer() == null && probe.Watches[^1].Token.IsCancellationRequested, "dars qulflanganda ko'rsatuv oynasi yopiladi");
        var before = probe.Watches.Count;
        await service.SendAsync(Open(A));
        await Task.Delay(500);
        CheckKit.Require(Viewer() == null && probe.Watches.Count == before, "qulflangan ekranda `show` oyna ochmaydi");
        // Xizmat ko'rsatuvni ochiq deb hisoblaydi va qayta yubormaydi: UI saqlab qo'yganini o'zi ochadi.
        await service.SendAsync(Status(locked: false));
        await CheckKit.Until(() => Viewer() != null && probe.Watches.Count > before, "lock tushgach saqlangan ko'rsatuv qayta yuborilmasdan ochiladi");
        await service.SendAsync(new ShowCloseMessage { ShowId = A });
        await CheckKit.Until(() => Viewer() == null, "ochilgan saqlangan ko'rsatuv showClose bilan yopiladi");

        service.Drain();
        before = probe.Watches.Count;
        await service.SendAsync(Status(locked: true));
        await service.SendAsync(Open(A));
        await service.SendAsync(new ShowCloseMessage { ShowId = A });
        await service.SendAsync(Status(locked: false));
        await Task.Delay(1200);
        CheckKit.Require(Viewer() == null && probe.Watches.Count == before && !service.HasQueued, "showClose saqlangan ko'rsatuvni ham bekor qiladi");
        await service.SendAsync(Status(locked: true));
        await service.SendAsync(Open(A));
        await service.SendAsync(Open(B));
        await service.SendAsync(Status(locked: false));
        await CheckKit.Until(() => probe.Watches.Count > before, "saqlangan eng yangi ko'rsatuv ochiladi");
        await Task.Delay(300);
        CheckKit.Require(probe.Watches.Count == before + 1 && probe.Watches[^1].Grant.ShowId == B, "faqat eng yangi saqlangan ko'rsatuv ochiladi");
        await service.SendAsync(new ShowCloseMessage { ShowId = B });
        await CheckKit.Until(() => Viewer() == null, "lock sinovi tugadi");
    }

    // Windows sessiyasi (Win+L): muvaffaqiyatsizlik emas (60 s taqiq yo'q), ochilgach ko'rsatuv qaytadi. Xabarga ishonilmaydi.
    private static async Task SessionLock(FakeService service, Probe probe)
    {
        var real = SessionState.Usable;
        SessionState.Usable = () => usable;
        try
        {
            await Opened(service, probe, Open(A), "sessiya sinovi: oyna ochildi");
            var window = Viewer()!;
            SendMessageW(window.Handle, 0x02B1, 7, 0);
            await Task.Delay(800);
            CheckKit.Require(!window.IsDisposed && window.Visible && !probe.Watches[^1].Token.IsCancellationRequested,
                "soxta WM_WTSSESSION_CHANGE (sessiya aslida qulflanmagan) oynani yopmaydi");

            service.Drain();
            var before = probe.Watches.Count;
            usable = false;
            SendMessageW(window.Handle, 0x02B1, 7, 0);
            await CheckKit.Until(() => Viewer() == null && probe.Watches[^1].Token.IsCancellationRequested, "sessiya qulfi: oyna va media to'xtaydi");
            await Task.Delay(1200);
            CheckKit.Require(!service.HasQueued && Viewer() == null && probe.Watches.Count == before, "qulf paytida showFailed yo'q va oyna qayta ochilmaydi");
            usable = true;
            await CheckKit.Until(() => Viewer() != null && probe.Watches.Count > before, "sessiya ochildi: ko'rsatuv xizmatsiz qaytadi");

            // Qulf xabari kelmasa ham holat so'rovi to'xtatadi; qulf paytida kelgan `show` saqlanadi.
            usable = false;
            await CheckKit.Until(() => Viewer() == null, "xabarsiz qulf ham oynani to'xtatadi");
            before = probe.Watches.Count;
            await service.SendAsync(Open(A));
            await Task.Delay(800);
            CheckKit.Require(Viewer() == null && probe.Watches.Count == before && !service.HasQueued, "qulflangan sessiyada `show` oyna ochmaydi");
            usable = true;
            await CheckKit.Until(() => Viewer() != null && probe.Watches.Count > before, "qulflangan paytda kelgan `show` ochilgach ko'rsatiladi");

            // Uzoq qulf: saqlangan token eskirgan bo'lishi mumkin, xizmatdan yangisi so'raladi (jazosiz).
            ShowViewer.GrantFreshFor = TimeSpan.FromSeconds(1);
            usable = false;
            await CheckKit.Until(() => Viewer() == null, "uzoq qulf: oyna yopildi");
            await Task.Delay(1500);
            before = probe.Watches.Count;
            service.Drain();
            usable = true;
            var again = await service.NextAsync<ShowFailedMessage>("uzoq qulfdan keyin yangi ruxsat so'raladi", 8);
            CheckKit.Require(again is { Reason: "session" } && again.ShowId == A && Viewer() == null && probe.Watches.Count == before,
                "eskirgan token ishlatilmaydi: showFailed{A, session}");
            await Opened(service, probe, Open(A), "xizmat qayta yuborgach ko'rsatuv ochiladi");
            ShowViewer.GrantFreshFor = TimeSpan.FromMinutes(5);
            await service.SendAsync(new ShowCloseMessage { ShowId = A });
            await CheckKit.Until(() => Viewer() == null, "sessiya sinovi: ko'rsatuv yopildi");

            // Taqdimot (oynasiz): sessiya qulfida davom etadi (kadr yuborilmaydi); shu paytda uzilsa jazolanmaydi va ochilgach qayta boshlanadi.
            var presents = probe.Presents.Count;
            await Opened(service, probe, Open(A, ShowRole.Publish), "sessiya sinovi: taqdimot boshlandi");
            service.Drain();
            usable = false;
            await Task.Delay(1200);
            CheckKit.Require(Badge() != null && !probe.Presents[^1].Token.IsCancellationRequested, "sessiya qulfi taqdimotni to'xtatmaydi");
            probe.PresentBroken.SetException(new IOException("media uzildi"));
            await CheckKit.Until(() => Badge() == null, "qulfda uzilgan taqdimot yopiladi");
            await Task.Delay(800);
            CheckKit.Require(!service.HasQueued && probe.Presents.Count == presents + 1, "qulfda uzilish showFailed yubormaydi va qayta boshlamaydi");
            usable = true;
            await CheckKit.Until(() => probe.Presents.Count == presents + 2 && Badge() != null, "sessiya ochildi: taqdimot qaytadi");
            await service.SendAsync(new ShowCloseMessage { ShowId = A });
            await CheckKit.Until(() => Badge() == null, "sessiya sinovi tugadi");
        }
        finally
        {
            SessionState.Usable = real;
            usable = true;
            ShowViewer.GrantFreshFor = TimeSpan.FromMinutes(5);
        }
    }

    private static async Task Failures(FakeService service, Probe probe)
    {
        service.Drain();
        // Media jarayoni xatosi: oyna yopiladi va xizmat xabardor.
        probe.FailWatch = true;
        await service.SendAsync(Open(A));
        var failed = await service.NextAsync<ShowFailedMessage>("media xatosi: showFailed");
        await CheckKit.Until(() => Viewer() == null, "media xatosida oyna yopiladi");
        CheckKit.Require(failed.ShowId == A && failed.Reason == "media", "showFailed{A, media}");
        probe.FailWatch = false;

        // Oqim ochilmadi: 20 s kutilmaydi, aniq sabab va raqamlar xizmat jurnaliga, holatga mos matn o'quvchiga boradi (`null`: bildirishnoma yo'q).
        foreach (var (fault, reason, notice) in new (Exception, string, string?)[]
                 {
                     (new VideoStreamException("codec", "VP8"), "codec", "showUnsupported"), (new VideoStreamException("decoder_layout", "stride"), "decoder_layout", "showDecodeFailed"),
                     (new VideoStreamException("decoder", "hr"), "decoder", "showDecodeFailed"), (new InvalidDataException("blok uzunligi"), "media_block", null),
                 })
        {
            var notices = probe.Events.Count(e => e.StartsWith("notice:"));
            probe.Fault = fault;
            await service.SendAsync(Open(A));
            failed = await service.NextAsync<ShowFailedMessage>($"oqim ochilmadi: showFailed {reason}");
            await CheckKit.Until(() => Viewer() == null, "oqim ochilmasa oyna yopiladi");
            var shown = probe.Events.Where(e => e.StartsWith("notice:")).Skip(notices).SingleOrDefault();
            CheckKit.Require(failed.ShowId == A && failed.Reason == reason && failed.Details == "in=3 held=1" && shown == (notice == null ? null : "notice:" + notice),
                $"showFailed{{A, {reason}}} raqamlar bilan, o'quvchiga {notice ?? "matn yo'q"} (olingan {failed.Reason}, {failed.Details}, {shown})");
        }
        probe.Fault = null;

        // Dekodlangan kadr kelmadi (sinovda 2 s, haqiqatda 20 s).
        probe.SilentWatch = true;
        await service.SendAsync(Open(A));
        // Xizmat tasdig'i kelib turadi: sabab faqat kadr yo'qligi bo'lsin.
        using var confirming = new CancellationTokenSource();
        var keepAlive = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    await service.SendAsync(new ShowConfirmMessage { ShowId = A });
                    await Task.Delay(300, confirming.Token);
                }
            }
            catch (Exception) { }
        });
        failed = await service.NextAsync<ShowFailedMessage>("kadr kelmadi: showFailed", 8);
        await confirming.CancelAsync();
        await keepAlive;
        CheckKit.Require(failed.ShowId == A && failed.Reason == "video" && failed.Details == "in=9 held=9" && Viewer() == null, $"kadr kelmasa oyna yopiladi, showFailed{{A, video}} (sabab {failed.Reason}, oyna {(Viewer() == null ? "yo'q" : "bor")})");
        probe.SilentWatch = false;

        // Yaroqsiz ruxsat: begona host, token yo'q, juda uzun token. Oyna ochilmaydi, media ishga tushmaydi.
        var before = probe.Watches.Count;
        foreach (var bad in new[]
                 {
                     Open(A, url: "wss://evil.example:8443"), Open(A, url: "ws://hub.school.lan:8443"), Open(A, url: "wss://hub.school.lan:8443/rtc"),
                     Open(A) with { Token = "" }, Open(A) with { Token = new string('x', ShowViewer.MaxToken + 1) }, Open(A) with { Origin = "http://hub.school.lan:8443" },
                 })
        {
            await service.SendAsync(bad);
            var rejected = await service.NextAsync<ShowFailedMessage>($"yaroqsiz ruxsat: showFailed ({bad.Url}, token {bad.Token.Length})");
            CheckKit.Require(rejected is { Reason: "bad_grant" } && rejected.ShowId == A && Viewer() == null && probe.Watches.Count == before, "yaroqsiz ruxsat: oyna ochilmaydi, media ishga tushmaydi");
        }
    }

    private static async Task Presenting(FakeService service, Probe probe)
    {
        service.Drain();
        var first = probe.Presents.Count;
        probe.Add("start");
        await Opened(service, probe, Open(A, ShowRole.Publish), "taqdimot: belgi ochildi");
        var badge = Badge()!;
        var all = probe.Events;
        var events = all.Skip(all.LastIndexOf("start")).ToList();
        CheckKit.Require(events.IndexOf("paint") > events.IndexOf("start") && events.IndexOf("present:badge-visible") > events.IndexOf("paint"),
            $"belgi chizildi (Paint), shundan keyingina uzatish boshlandi va u paytda belgi ko'rinib turardi ({string.Join(',', events)})");
        CheckKit.Require(probe.Presents[first].Grant is { Role: "publish", Token: "tok-a" }, "taqdimotchi ruxsati (publish) uzatishga beriladi");
        CheckKit.Require(Viewer() == null, "taqdimotda tomosha oynasi ochilmaydi");
        var style = (CreateParams)typeof(Control).GetProperty("CreateParams", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(badge)!;
        CheckKit.Require((style.ExStyle & 0x20) != 0 && (style.ExStyle & 0x0800_0000) != 0 && (style.ExStyle & 0x80) != 0,
            "belgi bosishga xalaqit bermaydi (WS_EX_TRANSPARENT), fokus olmaydi va vazifalar panelida yo'q");
        var recording = new RecordingIndicator(Strings.Uzbek);
        try
        {
            CheckKit.Require(await recording.ShowAsync(default) && recording.Visible && !recording.Bounds.IntersectsWith(badge.Bounds),
                $"yozuv va taqdimot belgilari bir-birini yopmaydi ({recording.Bounds} / {badge.Bounds})");
        }
        finally { ((IRecordingIndicator)recording).Close(); }
        var work = Screen.PrimaryScreen!.WorkingArea;
        CheckKit.Require(badge.Right == work.Right && badge.Top == work.Top + badge.Height && badge.TopMost && badge.Controls.OfType<Label>().Single().Text.Contains(Strings.Uzbek["showPresenting"]),
            "belgi yuqori o'ng burchakda, yozuv belgisining ostida, eng ustda va «Ekraningiz sinfga ko'rsatilmoqda»");

        // Lock, quvur uzilishi yoki xizmat yopsa uzatish va belgi to'xtaydi.
        await service.SendAsync(Status(locked: true));
        await CheckKit.Until(() => Badge() == null && probe.Presents[^1].Token.IsCancellationRequested, "lock: taqdimot to'xtadi, belgi yopildi");
        await service.SendAsync(Status(locked: false));
        await CheckKit.Until(() => probe.Presents.Count == first + 2 && Badge() != null, "lock tushgach taqdimot qayta yuborilmasdan boshlanadi");
        await service.SendAsync(new ShowCloseMessage { ShowId = B });
        await Task.Delay(300);
        CheckKit.Require(Badge() != null && !probe.Presents[^1].Token.IsCancellationRequested, "boshqa id ning showClose i taqdimotni to'xtatmaydi");
        service.Drain();
        await service.SendAsync(new ShowCloseMessage { ShowId = A });
        await CheckKit.Until(() => Badge() == null && probe.Presents[^1].Token.IsCancellationRequested, "o'qituvchi to'xtatdi (showClose): taqdimot to'xtadi");
        await Task.Delay(300);
        CheckKit.Require(!service.HasQueued, "xizmat to'xtatgan taqdimot showFailed yubormaydi");

        // Kodlovchi/media xatosi: showFailed va belgi yopiladi.
        probe.FailPresent = true;
        await service.SendAsync(Open(A, ShowRole.Publish));
        var failed = await service.NextAsync<ShowFailedMessage>("taqdimot xatosi: showFailed");
        await CheckKit.Until(() => Badge() == null, "taqdimot xatosida belgi yopiladi");
        CheckKit.Require(failed is { Reason: "media" } && failed.ShowId == A, "showFailed{A, media}");
        probe.FailPresent = false;

        // Belgi chizilishi tasdiqlanmasa (compositor tasdig'idan oldin yopildi) uzatish umuman boshlanmaydi.
        var presents = probe.Presents.Count;
        var flush = RenderConfirm.Flush;
        RenderConfirm.Flush = ct =>
        {
            probe.Indicator!.Close();
            return Task.CompletedTask;
        };
        try
        {
            await service.SendAsync(Open(A, ShowRole.Publish));
            failed = await service.NextAsync<ShowFailedMessage>("belgi tasdiqlanmadi: showFailed");
            CheckKit.Require(failed is { Reason: "indicator" } && probe.Presents.Count == presents, "belgi tasdiqlanmasa uzatish boshlanmaydi (kadr olinmaydi)");
        }
        finally { RenderConfirm.Flush = flush; }
    }

    // "Yozib olinmoqda" va "sinfga ko'rsatilmoqda" belgilari to'liq ekranli oynalarimiz (ko'rsatuv, lock) ustida qoladi: qaysi biri oldin ochilgan
    // bo'lsa ham, oyna ko'tarilsa ham. Haqiqiy z-tartib yuriladi.
    private static async Task BadgesStayOnTop(FakeService service, Probe probe)
    {
        service.Drain();
        // Avval oyna, keyin belgilar.
        await Opened(service, probe, Open(A), "z-tartib: ko'rsatuv oynasi belgilardan oldin ochildi");
        var recording = new RecordingIndicator(Strings.Uzbek);
        var presenting = new PresentIndicator(Strings.Uzbek);
        bool Above(Form window) => OverlayChecks.IsAbove(recording.Handle, window.Handle) && OverlayChecks.IsAbove(presenting.Handle, window.Handle);
        // Bosilgan oyna o'z qatlamining tepasiga chiqadi. Wine'da `BringToFront`/`Activate` eng ustki oynani goh ko'tarmaydi, shuning uchun HWND_TOPMOST.
        static void Raise(Form window) => OverlayChecks.SetWindowPos(window.Handle, -1 /* HWND_TOPMOST */, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
        // Oyna eng ustki holatini yo'qotsa `Reassert` uni yana ko'taradi.
        async Task Reasserted(Form window, string what)
        {
            // Oddiy oyna ortiga qo'yilgan oyna eng ustki holatini yo'qotadi. HWND_NOTOPMOST bilan emas: egasi yashirin oynani Wine goh tushirmaydi
            // va tekshiruv bo'sh o'tadi, shuning uchun tushganini ham tekshiramiz.
            using var plain = new Form();
            plain.Show();
            OverlayChecks.SetWindowPos(window.Handle, plain.Handle, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
            CheckKit.Require((OverlayChecks.GetWindowLongPtrW(window.Handle, -20 /* GWL_EXSTYLE */) & 0x8) == 0, $"{what}: eng ustki holati tushirildi");
            await CheckKit.Until(() => (OverlayChecks.GetWindowLongPtrW(window.Handle, -20 /* GWL_EXSTYLE */) & 0x8) != 0, $"{what}: Reassert eng ustki holatni qaytardi");
            CheckKit.Require(Above(window), $"{what}: Reassert dan keyin ham belgilar ustida");
        }
        try
        {
            CheckKit.Require(await recording.ShowAsync(default) && await presenting.ShowAsync(default), "z-tartib: ikkala belgi ochildi");
            CheckKit.Require(Above(Viewer()!), "keyin ochilgan belgilar ko'rsatuv oynasi ustida");
            await service.SendAsync(new ShowCloseMessage { ShowId = A });
            await CheckKit.Until(() => Viewer() == null, "z-tartib: oyna yopildi");

            // Avval belgilar, keyin oyna.
            await Opened(service, probe, Open(B), "z-tartib: ko'rsatuv oynasi belgilar turganda ochildi");
            var window = Viewer()!;
            CheckKit.Require(Above(window), "keyin ochilgan ko'rsatuv oynasi belgilarni yopmaydi");
            Raise(window);
            CheckKit.Require(Above(window), "ko'rsatuv oynasi ko'tarilsa ham belgilar ustida");
            await service.SendAsync(new ShowConfirmMessage { ShowId = B });
            await Reasserted(window, "ko'rsatuv oynasi");
            await service.SendAsync(new ShowCloseMessage { ShowId = B });
            await CheckKit.Until(() => Viewer() == null, "z-tartib: oyna yana yopildi");

            // Lock overlay (yozuv dars qulfida ham davom etadi). Ko'rsatuv oynasisiz: yopilayotgan oyna ham belgilarni ko'taradi.
            await service.SendAsync(Status(locked: true));
            await CheckKit.Until(() => Application.OpenForms.OfType<OverlayWindow>().Any(), "z-tartib: lock overlay chiqdi");
            var overlay = Application.OpenForms.OfType<OverlayWindow>().First();
            CheckKit.Require(Above(overlay), "keyin ochilgan lock overlay belgilarni yopmaydi");
            Raise(overlay);
            CheckKit.Require(Above(overlay), "lock overlay ko'tarilsa ham belgilar ustida");
            await Reasserted(overlay, "lock overlay");
            await service.SendAsync(Status(locked: false));
            await CheckKit.Until(() => !Application.OpenForms.OfType<OverlayWindow>().Any(), "z-tartib sinovi tugadi");
        }
        finally
        {
            ((IRecordingIndicator)recording).Close();
            ((IRecordingIndicator)presenting).Close();
        }
    }

    private static async Task Disconnect(FakeService service, Probe probe)
    {
        await Opened(service, probe, Open(A), "uzilish sinovi: oyna ochildi");
        service.Drop();
        await CheckKit.Until(() => Viewer() == null && probe.Watches[^1].Token.IsCancellationRequested, "xizmat bilan quvur uzildi: oyna yopildi");
        await service.NextAsync<HelloMessage>("UI qayta ulandi");
        service.Drain();
        await Opened(service, probe, Open(A, ShowRole.Publish), "uzilish sinovi: taqdimot ochildi");
        await CheckKit.Until(() => probe.Presents[^1].Grant.Role == "publish" && !probe.Presents[^1].Token.IsCancellationRequested, "uzatish boshlandi");
        service.Drop();
        await CheckKit.Until(() => Badge() == null && probe.Presents[^1].Token.IsCancellationRequested, "quvur uzildi: taqdimot to'xtadi, belgi yopildi");
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll")]
    private static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);
}
