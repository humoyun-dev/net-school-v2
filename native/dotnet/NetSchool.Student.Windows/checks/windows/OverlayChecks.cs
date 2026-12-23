using System.Diagnostics;
using System.Runtime.InteropServices;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--overlay`: bloklash oynalari fake quvur serveri bilan (xizmat o'rnida). Holat quvur orqali keladi; ko'p displey va
// displey o'zgarishi uchun ekranlar ro'yxati almashtiriladi (Xvfb'da bitta displey bor).
internal static class OverlayChecks
{
    private static readonly Guid Lesson = Guid.Parse("951703e5-9b47-454c-b41f-01a5a1d0551b");
    private const int WmQueryEndSession = 0x0011, WmClose = 0x0010, WmSysCommand = 0x0112, WmSysKeyDown = 0x0104, WmDisplayChange = 0x007E;
    private const int ScClose = 0xF060, ScMinimize = 0xF020, ScMove = 0xF010;
    private const int ExToolWindow = 0x80, ExTopmost = 0x8, GwlExStyle = -20;

    private static AgentStatus Locked(long remainingMs, Enforcement enforcement = Enforcement.Soft, string? message = null, bool locked = true) =>
        new(HubState.Online, null, Lesson, new OverlayView(locked, message, Lesson), locked ? remainingMs : 0, enforcement, null, "off", "off");

    internal static int Run()
    {
        var service = new FakeService();
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false);
        return CheckKit.Run(app, async () =>
        {
            try { await Scenario(service, app); }
            finally { await service.DisposeAsync(); }
        });
    }

    // Yorliqlar bloki (birinchisining tepasidan oxirgisining pastigacha) oyna o'rtasida.
    private static Task Centered(OverlayWindow window, string state) => CheckKit.Until(
        () => Math.Abs(window.Labels.Min(l => l.Top) + window.Labels.Max(l => l.Bottom) - window.ClientSize.Height) <= 4,
        $"{state}: yorliqlar bloki oyna markazida");

    // `--overlay-exit`: lock ko'rinib turganda `Application.Exit()` jarayonni tugatadi (overlay chiqishni veto qilmaydi).
    internal static int RunExit()
    {
        var service = new FakeService();
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false);
        var exited = false;
        SynchronizationContext.Current!.Post(async _ =>
        {
            try
            {
                await service.NextAsync<HelloMessage>("UI hello yubordi");
                await service.SendAsync(new StatusMessage { Status = Locked(60_000) });
                await CheckKit.Until(() => app.Overlay.Windows.Count > 0, "lock ko'rinib turibdi");
                Application.Exit();
                await Task.Delay(5000);
                Console.Error.WriteLine("YIQILDI: Application.Exit() lock ko'rinib turganda jarayonni tugatmadi");
                Environment.Exit(1);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex);
                Environment.Exit(1);
            }
        }, null);
        Application.Run(app);
        exited = true;
        CheckKit.Require(exited, "Application.Exit() lock ko'rinib turganda jarayonni tugatdi");
        app.Dispose();
        service.DisposeAsync().AsTask().GetAwaiter().GetResult();
        return 0;
    }

    // `--post <oyna> <xabar> <wParam> <lParam>`: boshqa jarayondan xabar yuboradi (xabar natijasi chiqish kodi).
    internal static int Post(string[] args) =>
        (int)SendMessageW(nint.Parse(args[0]), uint.Parse(args[1]), nint.Parse(args[2]), nint.Parse(args[3]));

    private static async Task<int> PostFromOtherProcess(nint window, int message, int wParam)
    {
        using var child = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, ["--post", window.ToString(), message.ToString(), wParam.ToString(), "0"]) { UseShellExecute = false })!;
        await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
        return child.ExitCode;
    }

    private static async Task Scenario(FakeService service, StudentApp app)
    {
        var s = Strings.Uzbek;
        var overlay = app.Overlay;
        await service.NextAsync<HelloMessage>("UI birinchi bo'lib hello yubordi");
        CheckKit.Equal(overlay.Windows.Count, 0, "dars qulflanmagan: overlay oynasi yo'q");

        // 1. Yumshoq bloklash: har displeyga bitta oyna, ekranni to'liq qoplaydi.
        var screens = Screen.AllScreens.Select(x => x.Bounds).ToArray();
        var before = ScreenPixel(screens[0].Left, screens[0].Top);
        var message = "Dars 2-xonada & <b>davom</b> %s {0}";
        await service.SendAsync(new StatusMessage { Status = Locked(60_000, message: message) });
        await CheckKit.Until(() => overlay.Windows.Count == screens.Length && overlay.Windows.All(w => w.Visible), "yumshoq bloklash: har displeyga bitta ko'rinadigan oyna");
        var window = overlay.Windows[0];
        CheckKit.Equal(window.Bounds, screens[0], "oyna displey chegarasini aynan qoplaydi");
        CheckKit.Require(window.FormBorderStyle == FormBorderStyle.None && window.TopMost && !window.ShowInTaskbar && !window.ControlBox, "chegarasiz, eng ustki, vazifalar panelida yo'q, tugmasiz");
        CheckKit.Require((GetWindowLongPtrW(window.Handle, GwlExStyle) & ExToolWindow) != 0, "WS_EX_TOOLWINDOW qo'yilgan");
        CheckKit.Require(window.Texts.SequenceEqual([s["overlayTitle"], s["overlayNote"], message]), "sarlavha, 'Yumshoq bloklash' va sabab matni aynan shu holda");
        await Centered(overlay.Windows[0], "sabab bor");
        CheckKit.Require(window.Labels.All(l => !l.UseMnemonic), "yorliqlar mnemonikasiz (sabab '&' ni yutmaydi)");
        foreach (var (x, y, name) in Corners(screens[0]))
        {
            await CheckKit.Until(() => ScreenPixel(x, y) == ToColorRef(Theme.Back), $"{name} burchak pikseli overlay rangida (oldin 0x{before:X6})");
        }

        // 2. Daraja status.enforcement dan: bloklangan.
        await service.SendAsync(new StatusMessage { Status = Locked(60_000, Enforcement.Hard, message) });
        await CheckKit.Until(() => overlay.Windows[0].Texts.Contains(s["overlayNoteHard"]) && !overlay.Windows[0].Texts.Contains(s["overlayNote"]), "status.enforcement=hard: 'Bloklangan'");
        CheckKit.Require(overlay.Windows[0] == window, "daraja o'zgarganda oyna qayta ochilmadi (miltillamaydi)");
        // Sabab 200 belgidan (contract) ortig'i kesiladi, yo'qolsa qator ham yo'q.
        await service.SendAsync(new StatusMessage { Status = Locked(60_000, message: new string('Ж', 250)) });
        await CheckKit.Until(() => overlay.Windows[0].Texts.Contains(new string('Ж', 200)) && !overlay.Windows[0].Texts.Contains(s["overlayNoteHard"]), "sabab 200 belgiga kesildi, daraja yumshoqqa qaytdi");
        await service.SendAsync(new StatusMessage { Status = Locked(60_000) });
        await CheckKit.Until(() => overlay.Windows[0].Texts.SequenceEqual([s["overlayTitle"], s["overlayNote"]]), "sabab yo'q: sabab qatori ham yo'q");
        await Centered(overlay.Windows[0], "sabab yo'q");

        // 3. Oddiy yopish yo'llari: WM_CLOSE, Alt+F4, tizim menyusi, kichraytirish.
        SendMessageW(window.Handle, WmClose, 0, 0);
        SendMessageW(window.Handle, WmSysCommand, ScClose, 0);
        SendMessageW(window.Handle, WmSysKeyDown, 0x73, 1 << 29);
        // Tizim menyusi buyruqlari oynaga tegmaydi: WndProc rad etadi (kutmasdan, 250 ms tekshiruvi qaytarishidan oldin).
        SendMessageW(window.Handle, WmSysCommand, ScMinimize, 0);
        CheckKit.Require(window.WindowState == FormWindowState.Normal && window.Bounds == screens[0], "SC_MINIMIZE darhol rad etildi (kutmasdan)");
        SendMessageW(window.Handle, WmSysCommand, ScMove, 0);
        ShowWindow(window.Handle, 6);
        // Boshqa jarayon "tizim o'chirilmoqda" deb yolg'on aytsa ham keyingi WM_CLOSE oynani yopmaydi; o'chirish to'silmaydi (TRUE).
        CheckKit.Equal(await PostFromOtherProcess(window.Handle, WmQueryEndSession, 0), 1, "WM_QUERYENDSESSION(0) boshqa jarayondan: o'chirish to'silmaydi (TRUE)");
        await PostFromOtherProcess(window.Handle, WmClose, 0);
        await PostFromOtherProcess(window.Handle, 0x0016 /* WM_ENDSESSION */, 1);
        await PostFromOtherProcess(window.Handle, WmClose, 0);
        await Task.Delay(800);
        CheckKit.Require(!window.IsDisposed && window.Visible && overlay.Windows.Count == screens.Length && overlay.Windows[0] == window, "WM_CLOSE, SC_CLOSE, Alt+F4 oynani yopmadi");
        CheckKit.Require(window.WindowState == FormWindowState.Normal && window.Bounds == screens[0], "kichraytirish (SC_MINIMIZE va ShowWindow) oynani qaytardi");
        MoveWindow(window.Handle, 5, 5, 100, 100, true);
        await CheckKit.Until(() => window.Bounds == screens[0], "siljitilgan/kichraytirilgan oyna joyiga qaytdi");
        SetWindowPos(window.Handle, -2 /* HWND_NOTOPMOST */, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
        await CheckKit.Until(() => (GetWindowLongPtrW(window.Handle, GwlExStyle) & ExTopmost) != 0, "eng ustki holati tushirilsa qaytariladi");
        ShowWindow(window.Handle, 0 /* SW_HIDE */);
        await CheckKit.Until(() => IsWindowVisible(window.Handle), "yashirilgan overlay oynasi qayta ko'rsatildi");

        // Lock vaqtida kelgan xabar oynasi overlay ustida (z-tartib) va u turganda overlay uni yopib qo'ymaydi.
        service.Drain();
        await service.SendAsync(new ShowMessage { CommandId = Guid.NewGuid(), Text = "Lock vaqtidagi xabar", TtlMs = 20_000 });
        CheckKit.Require((await service.NextAsync<RenderedMessage>("lock vaqtidagi xabar chizildi")).Ok, "lock vaqtida xabar chizildi (rendered ok)");
        var messageWindow = Application.OpenForms.OfType<MessageWindow>().Single();
        CheckKit.Require(IsAbove(messageWindow.Handle, window.Handle), "xabar oynasi overlay ustida");
        await Task.Delay(700);
        CheckKit.Require(IsAbove(messageWindow.Handle, window.Handle) && messageWindow.Visible, "overlay tekshiruvlaridan keyin ham xabar oynasi ustida");
        messageWindow.Close();

        // 4. Ulanish uzilsa overlay qoladi (ijara hali tugamagan), unlock <= 1 s da yopadi.
        service.Drop();
        await Task.Delay(700);
        CheckKit.Require(overlay.Windows.Count == screens.Length && window.Visible, "quvur uzildi: overlay ijaradan oldin tushmadi");
        await service.NextAsync<HelloMessage>("qayta ulanishdagi hello");
        var unlock = Stopwatch.GetTimestamp();
        await service.SendAsync(new StatusMessage { Status = Locked(0, locked: false) });
        await CheckKit.Until(() => overlay.Windows.Count == 0 && window.IsDisposed, "unlock: oyna yopildi");
        var closed = Stopwatch.GetElapsedTime(unlock).TotalMilliseconds;
        CheckKit.Require(closed <= 1000, $"unlock status'dan oyna yopilguncha {closed:F0} ms (<= 1000)");
        await CheckKit.Until(() => ScreenPixel(screens[0].Left, screens[0].Top) == before, "unlockdan keyin burchak pikseli avvalgi holatda");

        // 5. Ijara: ulanish uzilgach remaining=3000 bo'lsa oyna ~3 s dan keyin yopiladi. UI o'z soatini sanaydi.
        var lease = Stopwatch.GetTimestamp();
        await service.SendAsync(new StatusMessage { Status = Locked(3_000) });
        await CheckKit.Until(() => overlay.Windows.Count == screens.Length, "remaining=3000: overlay chiqdi");
        service.Drop();
        await Task.Delay(1500);
        CheckKit.Require(overlay.Windows.Count == screens.Length, "ijaraning yarmida oyna hali turibdi");
        await CheckKit.Until(() => overlay.Windows.Count == 0, "ijara tugadi: oyna o'zi yopildi (xizmat jim)", seconds: 5);
        var held = Stopwatch.GetElapsedTime(lease).TotalMilliseconds;
        CheckKit.Require(held is >= 2900 and <= 3800, $"overlay {held:F0} ms turdi (kutilgan ~3000)");

        // 6. Muddati o'tgan yoki 0 qolgan lock ekranda qolmaydi; yangi status ijarani yangilaydi.
        await service.NextAsync<HelloMessage>("ijaradan keyin qayta ulandi");
        await service.SendAsync(new StatusMessage { Status = Locked(0) });
        await Task.Delay(500);
        CheckKit.Equal(overlay.Windows.Count, 0, "locked, lekin remaining=0: oyna ochilmaydi (eskirgan lock)");
        await service.SendAsync(new StatusMessage { Status = Locked(2_000) });
        await CheckKit.Until(() => overlay.Windows.Count == screens.Length, "remaining=2000: overlay chiqdi");
        await service.SendAsync(new StatusMessage { Status = Locked(60_000) });
        await Task.Delay(3000);
        CheckKit.Equal(overlay.Windows.Count, screens.Length, "yangi status ijarani uzaytirdi: 3 s dan keyin ham turibdi");
        await service.SendAsync(new StatusMessage { Status = Locked(60_000, locked: false) });
        await CheckKit.Until(() => overlay.Windows.Count == 0, "yana unlock");
        CheckKit.Equal(Application.OpenForms.OfType<OverlayWindow>().Count(), 0, "ochiq overlay oynalari qolmadi");

        // 7. Ko'p displey va displey o'zgarishi (ekranlar ro'yxati almashtiriladi; Xvfb'da bitta displey bor).
        var layout = new[] { new Rectangle(0, 0, 640, 480), new Rectangle(640, 0, 800, 600) };
        using var marshal = new Control();
        _ = marshal.Handle;
        var fake = new OverlayWindows(marshal, s, () => layout);
        try
        {
            fake.Apply(Locked(60_000));
            CheckKit.Require(fake.Windows.Select(w => w.Bounds).SequenceEqual(layout), "ikki displey: ikki oyna, har biri o'z displeyini qoplaydi");
            var first = fake.Windows[0];
            var queries = fake.ScreenQueries;
            fake.Apply(Locked(10_000_000));
            CheckKit.Require(fake.RemainingMs is > 100_000 and <= 120_000, $"ijara 120 s bilan cheklanadi ({fake.RemainingMs} ms)");
            fake.Apply(Locked(60_000));
            layout = [new Rectangle(0, 0, 640, 480), new Rectangle(640, 0, 800, 600), new Rectangle(-1024, 0, 1024, 768)];
            // Tizim hodisasi: WM_DISPLAYCHANGE hammaga yuboriladi, SystemEvents.DisplaySettingsChanged orqali qayta joylanadi.
            SendMessageTimeoutW(0xFFFF, WmDisplayChange, 32, 0, 2 /* SMTO_ABORTIFHUNG */, 1000, out _);
            await CheckKit.Until(() => fake.Windows.Count == 3, "proyektor ulandi (DisplaySettingsChanged): uchinchi oyna ochildi");
            CheckKit.Require(fake.ScreenQueries > queries && fake.Windows.Select(w => w.Bounds).SequenceEqual(layout) && fake.Windows[0] == first, "mavjud oynalar saqlandi, yangisi proyektorni qopladi");
            layout = [new Rectangle(0, 0, 1000, 700)];
            fake.Relayout();
            CheckKit.Require(fake.Windows.Select(w => w.Bounds).SequenceEqual(layout), "proyektor uzildi, ruxsat o'zgardi: bitta oyna yangi chegarada");
            CheckKit.Equal(Application.OpenForms.OfType<OverlayWindow>().Count(), 1, "ortiqcha oynalar yopildi (ochiq overlay oynasi bitta)");
            // Hodisa yetib kelmasa ham (quvur uzilgan): taymer ~1 s da displey ro'yxatini qayta o'qiydi, yorliq kengligi yangilanadi.
            layout = [new Rectangle(0, 0, 500, 400)];
            await CheckKit.Until(() => fake.Windows.Count == 1 && fake.Windows[0].Bounds.Width == 500, "displey hodisasisiz ham qoplam ~1 s da tiklandi", seconds: 3);
            CheckKit.Require(fake.Windows[0].Labels.All(l => l.MaximumSize.Width == 420), "yangi o'lcham uchun yorliq kengligi yangilandi");
            fake.Apply(Locked(0, locked: false));
            CheckKit.Equal(fake.Windows.Count, 0, "unlock: hammasi yopildi");
        }
        finally { fake.Dispose(); }
        CheckKit.Equal(Application.OpenForms.OfType<OverlayWindow>().Count(), 0, "Dispose'dan keyin overlay oynalari yo'q");

        // Lock ko'rinib turganda Application.Exit() jarayonni tugatadi (alohida jarayon).
        using var exit = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, ["--overlay-exit"]) { UseShellExecute = false })!;
        await exit.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(120));
        CheckKit.Equal(exit.ExitCode, 0, "Application.Exit() lock ko'rinib turganda jarayonni tugatdi (alohida jarayon)");
    }

    private static IEnumerable<(int X, int Y, string Name)> Corners(Rectangle r) =>
    [
        (r.Left, r.Top, "yuqori chap"), (r.Right - 1, r.Top, "yuqori o'ng"), (r.Left, r.Bottom - 1, "pastki chap"), (r.Right - 1, r.Bottom - 1, "pastki o'ng"),
    ];

    // Ekran pikseli (CopyFromScreen): oyna ichidagi emas, haqiqatan ekranda ko'ringani. 0xRRGGBB.
    private static uint ScreenPixel(int x, int y)
    {
        using var bitmap = new Bitmap(1, 1);
        using (var g = Graphics.FromImage(bitmap)) g.CopyFromScreen(x, y, 0, 0, new Size(1, 1));
        return (uint)bitmap.GetPixel(0, 0).ToArgb() & 0xFFFFFF;
    }

    // `window` ro'yxatda `other` dan yuqorida (GW_HWNDPREV zanjiri).
    internal static bool IsAbove(nint window, nint other)
    {
        for (var h = GetWindow(other, 3); h != 0; h = GetWindow(h, 3))
            if (h == window) return true;
        return false;
    }

    private static uint ToColorRef(Color c) => (uint)(c.R << 16 | c.G << 8 | c.B);

    [DllImport("user32.dll", ExactSpelling = true)] private static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern nint SendMessageTimeoutW(nint window, uint message, nint wParam, nint lParam, uint flags, uint timeout, out nint result);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll", ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll", ExactSpelling = true)] internal static extern nint GetWindowLongPtrW(nint window, int index);
    [DllImport("user32.dll", ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ShowWindow(nint window, int command);
    [DllImport("user32.dll", ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool MoveWindow(nint window, int x, int y, int width, int height, [MarshalAs(UnmanagedType.Bool)] bool repaint);
    [DllImport("user32.dll", ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
