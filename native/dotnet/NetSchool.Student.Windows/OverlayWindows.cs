using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using NetSchool.Device;

namespace NetSchool.Student.Windows;

// Dars qulflanganda (Companion `main/windows.ts` overlay qismi, `renderer/overlay.ts`): har displeyga bitta chegarasiz, eng ustki
// oyna. Sabab matni faqat `Label.Text` ga beriladi, daraja `status.enforcement` dan olinadi. Oyna oddiy yo'llar bilan yopilmaydi
// (WM_CLOSE, Alt+F4, tizim menyusi, kichraytirish). Klaviatura bilan qattiq bloklash SYSTEM tomonida (Task 12), bu yerda yo'q.
// Hammasi UI oqimida. Overlay `status.overlayRemainingMs` ni UI ning o'z monoton soatida sanaydi: quvur uzilsa ham ijaradan
// uzoq turmaydi (spec §10). Holat xizmatniki: har yangi status ijarani yangilaydi, qulf bo'lmasa yoki ijara 0 bo'lsa oynalar yopiladi.
internal sealed partial class OverlayWindows : IDisposable
{
    // Eng ustki holatni tekshirish va ijara muddatini kuzatish oralig'i.
    internal static readonly TimeSpan Tick = TimeSpan.FromMilliseconds(250);
    // Contract (`commands.ts`): overlay.lock sababi 0..200 belgi.
    internal const int MaxReasonChars = 200;

    private readonly Control ui;
    private readonly Strings strings;
    private readonly Func<IReadOnlyList<Rectangle>> screens;
    private readonly List<OverlayWindow> windows = [];
    private readonly System.Windows.Forms.Timer timer = new() { Interval = (int)Tick.TotalMilliseconds };
    private string note = "", reason = "";
    // Monoton soatdagi tugash vaqti (Stopwatch ticks).
    private long deadline;
    private int screenQueries;
    private int ticks;
    private bool disposed;

    internal OverlayWindows(Control ui, Strings strings, Func<IReadOnlyList<Rectangle>>? screens = null)
    {
        (this.ui, this.strings) = (ui, strings);
        this.screens = screens ?? (() => Screen.AllScreens.Select(s => s.Bounds).ToArray());
        timer.Tick += (_, _) => Watch();
        SystemEvents.DisplaySettingsChanged += OnDisplayChanged;
    }

    internal IReadOnlyList<OverlayWindow> Windows => windows;

    // Sinov uchun: ijaradan qolgan vaqt (UI ning monoton soati bo'yicha).
    internal long RemainingMs => windows.Count == 0 ? 0 : Math.Max(0, (long)Stopwatch.GetElapsedTime(Stopwatch.GetTimestamp(), deadline).TotalMilliseconds);

    // Sinov uchun: ekranlar ro'yxati necha marta so'ralgan.
    internal int ScreenQueries => Volatile.Read(ref screenQueries);

    // Xizmatdan holat keldi.
    internal void Apply(AgentStatus status)
    {
        if (disposed) return;
        if (!status.Overlay.Locked || status.OverlayRemainingMs <= 0)
        {
            Release();
            return;
        }
        // Ijara hubdagi 120 s dan uzun bo'lmaydi: noto'g'ri yoki eskirgan qiymat soatni cheksiz uzaytirmasin. Haqiqiy lock uchun
        // xizmat har sekund yangi holat yuboradi (har biri hisobni qayta boshlaydi).
        var remaining = Math.Min(status.OverlayRemainingMs, OverlayLease.DefaultLeaseMs);
        deadline = Stopwatch.GetTimestamp() + checked((long)(remaining / 1000.0 * Stopwatch.Frequency));
        var nextNote = strings[status.Enforcement == Enforcement.Hard ? "overlayNoteHard" : "overlayNote"];
        var nextReason = ServiceLink.Capped(status.Overlay.Message ?? "", MaxReasonChars);
        var changed = nextNote != note || nextReason != reason;
        (note, reason) = (nextNote, nextReason);
        // Taymer oyna ochishdan oldin: ochishda xato bo'lsa ham ijara tugagach oynalar yopiladi.
        timer.Start();
        Layout(changed);
    }

    // Displey ro'yxati yoki o'lchami o'zgardi: oynalar qayta joylanadi (oyna yo'qolmaydi).
    internal void Relayout()
    {
        if (!disposed && windows.Count > 0) Layout(false);
    }

    // SystemEvents o'z oqimida chaqiradi.
    private void OnDisplayChanged(object? sender, EventArgs e)
    {
        try
        {
            if (!ui.IsDisposed) ui.BeginInvoke(Relayout);
        }
        catch (Exception ex) when (ex is InvalidOperationException or ObjectDisposedException) { }
    }

    // Oynalar displeylarga indeks bo'yicha bog'lanadi: ro'yxat o'zgarsa ortiqchasi yopiladi, yetmaganlari ochiladi.
    private void Layout(bool rebuild)
    {
        Interlocked.Increment(ref screenQueries);
        var bounds = screens();
        if (rebuild)
            foreach (var window in windows) window.SetContent(note, reason);
        while (windows.Count > bounds.Count)
        {
            windows[^1].Release();
            windows.RemoveAt(windows.Count - 1);
        }
        for (var i = 0; i < bounds.Count; i++)
        {
            if (i == windows.Count)
            {
                var window = new OverlayWindow(strings["overlayTitle"], note, reason, bounds[i]);
                windows.Add(window);
                window.Show();
            }
            else windows[i].Cover(bounds[i]);
        }
    }

    private void Watch()
    {
        if (Stopwatch.GetTimestamp() >= deadline)
        {
            Release();
            return;
        }
        // Displey o'zgarishi hodisasi yetib kelmasa ham (quvur uzilgan, hodisa yo'qolgan) ~1 s da qoplam tiklanadi.
        if (++ticks % 4 == 0) Layout(false);
        else
            foreach (var window in windows) window.Reassert();
    }

    private void Release()
    {
        timer.Stop();
        (note, reason) = ("", "");
        foreach (var window in windows) window.Release();
        windows.Clear();
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        SystemEvents.DisplaySettingsChanged -= OnDisplayChanged;
        Release();
        timer.Dispose();
    }
}

// Bitta displeyni qoplaydigan oyna. `Release` dan boshqa yo'l bilan yopilmaydi.
internal sealed partial class OverlayWindow : Form
{
    private const int WsExToolWindow = 0x80, WsExTopmost = 0x8, GwlExStyle = -20;
    private const int WmSysCommand = 0x0112, ScSize = 0xF000, ScMove = 0xF010, ScMinimize = 0xF020, ScMaximize = 0xF030, ScClose = 0xF060;
    private const uint SwpNoSize = 0x1, SwpNoMove = 0x2, SwpNoActivate = 0x10;
    private const int WmQueryEndSession = 0x0011, WmEndSession = 0x0016, SwShowNoActivate = 4;
    private static readonly nint HwndTopmost = -1;

    private readonly string title;
    private Rectangle target;
    private bool releasing;

    internal OverlayWindow(string title, string note, string reason, Rectangle bounds)
    {
        target = bounds;
        FormBorderStyle = FormBorderStyle.None;
        ControlBox = false;
        MinimizeBox = false;
        MaximizeBox = false;
        ShowInTaskbar = false;
        ShowIcon = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        BackColor = Theme.Back;
        ForeColor = Theme.Fore;
        this.title = title;
        SetContent(note, reason);
    }

    internal List<Label> Labels { get; } = [];

    internal IEnumerable<string> Texts => Labels.Select(l => l.Text);

    // Sarlavha, daraja va sabab ekran o'rtasida: yuqori va pastki bo'sh qatorlar teng bo'linadi, yorliqlar markazlanadi.
    internal void SetContent(string note, string reason)
    {
        foreach (var old in Controls.Cast<Control>().ToArray())
        {
            Controls.Remove(old);
            old.Dispose();
        }
        Labels.Clear();
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, BackColor = Theme.Back };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        void Row(string text, float size, bool bold = false, bool muted = false)
        {
            var label = Theme.Label(text, muted, size, bold);
            label.MaximumSize = LabelLimit();
            label.TextAlign = ContentAlignment.TopCenter;
            label.Anchor = AnchorStyles.None;
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            layout.Controls.Add(label, 0, layout.RowStyles.Count - 1);
            Labels.Add(label);
        }
        Row(title, 26f, bold: true);
        Row(note, 12f, muted: true);
        if (reason != "") Row(reason, 18f);
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        // Elementsiz oxirgi qator RowCount siz hisobga olinmaydi va blok ekran pastiga tushadi.
        layout.RowCount = layout.RowStyles.Count;
        Controls.Add(layout);
    }

    // Displey o'zgardi: yangi chegara. Kichraytirilgan, siljitilgan yoki o'lchami o'zgargan oyna ham shu yerda qaytadi.
    internal void Cover(Rectangle bounds)
    {
        target = bounds;
        foreach (var label in Labels) label.MaximumSize = LabelLimit();
        Reassert();
    }

    private Size LabelLimit() => new(Math.Max(300, Math.Min(900, target.Width - 80)), 0);

    internal void Reassert()
    {
        if (IsDisposed || !IsHandleCreated) return;
        // Yashirilgan oyna (ShowWindow(SW_HIDE), boshqa jarayondan) qaytariladi; fokus olinmaydi.
        if (!IsWindowVisible(Handle)) ShowWindow(Handle, SwShowNoActivate);
        if (WindowState != FormWindowState.Normal) WindowState = FormWindowState.Normal;
        if (Bounds != target) Bounds = target;
        // Faqat eng ustki holat yo'qolgan bo'lsa: ustida turgan xabar va yordam oynalarini yopib qo'ymaslik uchun har safar ko'tarilmaydi.
        if ((GetWindowLongPtrW(Handle, GwlExStyle) & WsExTopmost) == 0)
            SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
    }

    internal void Release()
    {
        releasing = true;
        Close();
    }

    // Tugmasiz va Alt+Tab'da ko'rinmaydigan oyna.
    protected override CreateParams CreateParams
    {
        get
        {
            var p = base.CreateParams;
            p.ExStyle |= WsExToolWindow;
            return p;
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // `Application.Exit()` (ApplicationExitCall) o'z jarayonimizdan: to'sib bo'lmaydi, aks holda chiqish bekor bo'ladi.
        // Tizim o'chirilishi bu yerda emas, WndProc'da: begona jarayon yuborgan WM_QUERYENDSESSION/WM_CLOSE oynani yopa olmasin.
        if (!releasing && e.CloseReason != CloseReason.ApplicationExitCall) e.Cancel = true;
        base.OnFormClosing(e);
    }

    protected override void WndProc(ref Message m)
    {
        // Tizim o'chirilishi/chiqish: o'chirishni to'sib qo'ymaymiz (TRUE), lekin WinForms'ga bermaymiz. Aks holda `CloseReason`
        // `WindowsShutDown` ga o'tib, keyingi (soxta) WM_CLOSE oynani yopib yuborardi. Jarayonni tizim o'zi tugatadi.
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
        // Alt+F4 DefWindowProc'da SC_CLOSE ga aylanadi; kichraytirish, siljitish va o'lchamni o'zgartirish ham rad etiladi.
        if (!releasing && m.Msg == WmSysCommand && ((int)m.WParam & 0xFFF0) is ScClose or ScMinimize or ScMaximize or ScMove or ScSize) return;
        base.WndProc(ref m);
        RecordingIndicator.StayAbove(m.Msg);
    }

    [LibraryImport("user32.dll")]
    private static partial nint GetWindowLongPtrW(nint window, int index);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool IsWindowVisible(nint window);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ShowWindow(nint window, int command);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
