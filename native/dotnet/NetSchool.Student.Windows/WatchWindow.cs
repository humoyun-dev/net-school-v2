using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

// O'qituvchi ekrani oynasi (ADR 0020): asosiy displeyni to'liq qoplaydi, eng ustda va o'quvchi yopa olmaydi (tugma, Esc, Alt+F4, WM_CLOSE,
// tizim menyusi va kichraytirish e'tiborsiz). Faqat `Release` (xizmat yopdi, ijara tugadi, quvur uzildi) yoki Windows sessiyasi qulflanishi/uzilishi
// (haqiqiy holat bo'yicha, `SessionState`) uni yopadi. Ko'rsatadigan narsa bo'lmasa (aloqa yo'q, video kelmadi, bloklangan) oyna o'zi yopiladi, shuning uchun o'quvchini to'sib qolmaydi.
// Hubdan kelgan hech narsa chizilmaydi: faqat dekodlangan BGRA kadr (`VideoSurface`).
internal sealed partial class WatchWindow : Form
{
    private const int WsExToolWindow = 0x80, WsExTopmost = 0x8, GwlExStyle = -20;
    private const int WmSysCommand = 0x0112, ScSize = 0xF000, ScMove = 0xF010, ScMinimize = 0xF020, ScMaximize = 0xF030, ScClose = 0xF060;
    private const int WmWtsSessionChange = 0x02B1, WmQueryEndSession = 0x0011, WmEndSession = 0x0016, SwShowNoActivate = 4;
    private const uint SwpNoSize = 0x1, SwpNoMove = 0x2, SwpNoActivate = 0x10;
    private static readonly nint HwndTopmost = -1;

    private readonly WatchFrames frames;
    private readonly Rectangle target;
    private bool registered;
    private bool releasing;

    // `area`: sinov uchun (Xvfb'da bitta displey); berilmasa asosiy displey.
    internal WatchWindow(WatchFrames frames, Strings strings, Rectangle? area = null)
    {
        this.frames = frames;
        target = area ?? Screen.PrimaryScreen?.Bounds ?? new Rectangle(0, 0, 1280, 720);
        Text = "O'qituvchi namoyishi";
        FormBorderStyle = FormBorderStyle.None;
        ControlBox = false;
        MinimizeBox = false;
        MaximizeBox = false;
        ShowInTaskbar = false;
        ShowIcon = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Bounds = target;
        BackColor = Color.Black;
        Controls.Add(new VideoSurface(frames, strings["showConnecting"]) { Dock = DockStyle.Fill });
    }

    // Fokus olinmaydi: o'quvchi yozayotgan bo'lsa tasodifiy tugma bosilmasin va xabar oynalari ustida qolsin.
    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var p = base.CreateParams;
            p.ExStyle |= WsExToolWindow;
            return p;
        }
    }

    internal void Release()
    {
        releasing = true;
        if (!IsDisposed) Close();
    }

    // Yashirilgan, kichraytirilgan yoki siljitilgan oyna qaytariladi; eng ustki holat yo'qolsa tiklanadi.
    internal void Reassert()
    {
        if (IsDisposed || !IsHandleCreated || releasing) return;
        if (!IsWindowVisible(Handle)) ShowWindow(Handle, SwShowNoActivate);
        if (WindowState != FormWindowState.Normal) WindowState = FormWindowState.Normal;
        if (Bounds != target) Bounds = target;
        if ((GetWindowLongPtrW(Handle, GwlExStyle) & WsExTopmost) == 0)
            SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        registered = WTSRegisterSessionNotification(Handle, 0);
        // Sessiyani kuzatib bo'lmasa (qulf xabari kelmaydi) ko'rsatuv boshlanmaydi.
        if (!registered) frames.Stop("Windows sessiyasini kuzatib bo'lmadi.");
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        frames.Stop("Namoyish yopildi.");
        if (registered) WTSUnRegisterSessionNotification(Handle);
        registered = false;
        base.OnHandleDestroyed(e);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // `Application.Exit()` o'z jarayonimizdan: to'sib bo'lmaydi. Tizim o'chirilishi WndProc'da, shuning uchun begona xabar yopa olmaydi.
        if (!releasing && e.CloseReason != CloseReason.ApplicationExitCall) e.Cancel = true;
        else frames.Stop("Namoyish yopildi.");
        base.OnFormClosing(e);
    }

    protected override void WndProc(ref Message m)
    {
        // WM_WTSSESSION_CHANGE: mahalliy/RDP uzilishi, logoff yoki qulf. Xabarning o'ziga ishonilmaydi (soxtalashtirish mumkin). Qayta ochilish
        // `ShowViewer` da: sessiya ochilgach ko'rsatuv yangi oyna bilan qaytadi.
        if (m.Msg == WmWtsSessionChange && m.WParam.ToInt64() is 0x2 or 0x4 or 0x6 or 0x7 && !SessionState.Usable())
        {
            frames.Stop("Windows sessiyasi qulflandi yoki uzildi.");
            Release();
            return;
        }
        // Tizim o'chirilishi: TRUE qaytariladi, lekin WinForms'ga berilmaydi (keyingi soxta WM_CLOSE oynani yopmasin).
        if (m.Msg == WmQueryEndSession)
        {
            m.Result = 1;
            return;
        }
        if (m.Msg == WmEndSession)
        {
            m.Result = 0;
            return;
        }
        // Alt+F4 SC_CLOSE ga aylanadi; kichraytirish, siljitish va o'lcham o'zgartirish ham rad etiladi.
        if (!releasing && m.Msg == WmSysCommand && ((int)m.WParam & 0xFFF0) is ScClose or ScMinimize or ScMaximize or ScMove or ScSize) return;
        base.WndProc(ref m);
        RecordingIndicator.StayAbove(m.Msg);
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("wtsapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WTSRegisterSessionNotification(nint window, uint flags);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("wtsapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WTSUnRegisterSessionNotification(nint window);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    private static partial nint GetWindowLongPtrW(nint window, int index);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool IsWindowVisible(nint window);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ShowWindow(nint window, int command);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
