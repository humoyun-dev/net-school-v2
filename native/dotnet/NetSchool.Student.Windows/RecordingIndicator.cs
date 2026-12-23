using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

// Yozuv ko'rsatkichi ("Ekraningiz yozib olinmoqda"): yuqori o'ng burchakda 300x46, eng ustki, fokus olmaydi va sichqonchani o'tkazadi
// (ostidagi tugmalarni bosishga xalaqit bermaydi). Kadr olish ko'rsatkich chizilib tasdiqlangandan keyingina boshlanadi
// (`RenderConfirm`) va ko'rsatkich yo'qolsa darhol to'xtaydi (`IsShownNow`: boshqa ipdan chaqirilishi mumkin).
internal interface IRecordingIndicator
{
    // Oyna ochiladi, birinchi chizish tasdiqlanadi (`RenderConfirm`). Tasdiq bo'lmasa (muddat, yopilish, bekor qilish) `false`.
    Task<bool> ShowAsync(CancellationToken ct);

    // Oxirgi `IsShownNow == false` sababi (qisqa kod, log uchun).
    string LastReason { get; }

    // Hozir ko'rinib turibdimi (har kadrdan oldin tekshiriladi, UI ipidan tashqari ham xavfsiz).
    bool IsShownNow();

    // Qaytarib bo'lmaydigan yopilish: foydalanuvchi yoki tizim ko'rsatkichni yopdi.
    void Close();
}

// Ko'rinmas ko'rsatkich: yozuv uchun o'quvchi ekranida hech narsa chizilmaydi (egasi qarori 2026-12-23, Electron bazasiga qaytish —
// o'quvchiga yozuv to'g'risida bildirish yo'q). Kadr olish bu bilan to'xtamaydi; ogohlantirish foydalanuvchi qoidasi orqali (ADR 0030).
// `PresentIndicator` ("sinfga ko'rsatilmoqda") bundan foydalanmaydi: u ko'rinadigan bo'lib qoladi.
internal sealed class NullRecordingIndicator : IRecordingIndicator
{
    public Task<bool> ShowAsync(CancellationToken ct) => Task.FromResult(true);
    public string LastReason => "";
    public bool IsShownNow() => true;
    public void Close() { }
}

internal partial class RecordingIndicator : Form, IRecordingIndicator
{
    private const int WmNchittest = 0x0084, Httransparent = -1;
    private const int WsExToolwindow = 0x80, WsExNoactivate = 0x0800_0000;
    internal static readonly TimeSpan PaintTimeout = TimeSpan.FromSeconds(5);

    private readonly Label text;
    private volatile bool lost;
    private nint handle;
    private readonly Lock boundsGate = new();
    private Rectangle bounds;

    internal RecordingIndicator(Strings strings, Rectangle? area = null) : this(strings, area, "recordingOn") { }

    // `key`: belgi matni (`PresentIndicator` "showPresenting" beradi); oyna xatti-harakati bir xil.
    protected RecordingIndicator(Strings strings, Rectangle? area, string key)
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Size = new Size(300, 46);
        BackColor = Theme.Back;
        ForeColor = Theme.Fore;
        // Yuqori o'ng burchak (Companion: ish maydonining yuqori o'ngi).
        var work = area ?? Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 720);
        Location = new Point(work.Right - Width, work.Top);
        text = Theme.Label("● " + strings[key], size: 10.5f, bold: true);
        text.ForeColor = Theme.Bad;
        text.Dock = DockStyle.Fill;
        text.TextAlign = ContentAlignment.MiddleCenter;
        Controls.Add(text);
        text.Paint += (_, _) => Painted?.Invoke();
        HandleCreated += (_, _) => { handle = Handle; SetBounds(); };
        Move += (_, _) => SetBounds();
        VisibleChanged += (_, _) => { if (!Visible && IsHandleCreated) MarkLost("hidden"); };
        Resize += (_, _) => { if (WindowState == FormWindowState.Minimized) MarkLost("minimized"); };
        FormClosed += (_, _) => MarkLost("closed");
    }

    // Birinchi (va har) chizishda: sinov kadr olishdan oldin chizilganini tartib bo'yicha tekshiradi.
    internal event Action? Painted;

    private void SetBounds()
    {
        lock (boundsGate) bounds = Bounds;
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var p = base.CreateParams;
            p.ExStyle |= WsExToolwindow | WsExNoactivate;
            return p;
        }
    }

    protected override void WndProc(ref Message m)
    {
        // Sichqoncha oynadan o'tadi: ostidagi tugmalar bosiladi.
        if (m.Msg == WmNchittest) m.Result = Httransparent;
        else base.WndProc(ref m);
    }

    public async Task<bool> ShowAsync(CancellationToken ct)
    {
        try
        {
            Show();
            return await RenderConfirm.WaitAsync(this, text, PaintTimeout, ct);
        }
        catch (Exception e) when (e is ObjectDisposedException or InvalidOperationException)
        {
            return false;
        }
    }

    // Oxirgi marta nega ko'rinmagan (log uchun qisqa kod; yo'l yoki matn emas).
    public string LastReason { get; private set; } = "";

    // Sinov uchun: eng ustki bayroqni o'qish, kutish muddati va UI ipida bajarilgan qayta qo'yishlar soni.
    internal Func<nint, bool> TopmostProbe = IsTopmost;
    internal TimeSpan TopmostWait = TimeSpan.FromMilliseconds(250);
    private int reasserts;
    internal int Reasserts => Volatile.Read(ref reasserts);

    // HWND_TOPMOST | SWP_NOACTIVATE ni UI ipida bajaradi (oyna egasi). `done` berilsa bajarilgach belgilanadi. false: yuborib bo'lmadi (oyna yo'q).
    private bool Reassert(ManualResetEventSlim? done)
    {
        try
        {
            BeginInvoke(() =>
            {
                try
                {
                    SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNomove | SwpNosize | SwpNoactivate);
                    Interlocked.Increment(ref reasserts);
                }
                finally { done?.Set(); }
            });
            return true;
        }
        catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException)
        {
            return false;
        }
    }

    private string lostBy = "";

    private void MarkLost(string by)
    {
        if (!lost) lostBy = by;
        lost = true;
    }

    private bool No(string why)
    {
        LastReason = why;
        return false;
    }

    public bool IsShownNow()
    {
        var h = handle;
        if (lost) return No("lost_" + lostBy);
        if (h == 0) return No("no_handle");
        if (!RenderConfirm.IsWindowVisible(h)) return No("not_visible");
        if (RenderConfirm.IsIconic(h)) return No("minimized");
        // Boshqa eng ustki oyna ustiga chiqib ketishi mumkin. Har kadrda eng ustki holat KUTMASDAN qayta yuboriladi (UI ipiga PostMessage:
        // boshqa ipdan to'g'ridan-to'g'ri SetWindowPos UI ipi bilan sinxron xabar almashadi va Wine'da oqimni osib qo'ydi). Eng ustki bayroq
        // yo'qolgan bo'lsa qayta qo'yish yuboriladi va qisqa kutiladi; tiklanmasa yoki UI ip javob bermasa ko'rinmaydi deb hisoblanadi.
        // `IsTopmost` uslub bitini (WS_EX_TOPMOST) tekshiradi, boshqa oyna bilan z-tartib bo'yicha to'silishini emas: u fizik qatorda tekshiriladi.
        Reassert(null);
        if (!TopmostProbe(h))
        {
            using var done = new ManualResetEventSlim();
            if (!Reassert(done)) return No("disposed");
            if (!done.Wait(TopmostWait)) return No("topmost_timeout");
            if (!TopmostProbe(h)) return No("topmost_lost");
        }
        Rectangle area;
        lock (boundsGate) area = bounds;
        return Screen.AllScreens.Any(screen => screen.Bounds.IntersectsWith(area)) || No("off_screen");
    }

    // To'liq ekranli eng ustki oynalarimiz (ko'rsatuv, lock overlay) WndProc dan chaqiradi. Ular z-tartibda o'zgarsa (ochildi, ko'tarildi,
    // bosildi) ochiq belgilar (yozuv va taqdimot) yana ustiga chiqadi: ko'rinmaydigan belgi bilan ekran olinmasin. UI oqimi.
    internal static void StayAbove(int message)
    {
        const int WmWindowPosChanged = 0x0047;
        const uint SwpNoSize = 0x1, SwpNoMove = 0x2, SwpNoActivate = 0x10, SwpNoOwnerZOrder = 0x200;
        if (message != WmWindowPosChanged) return;
        foreach (var badge in Application.OpenForms.OfType<RecordingIndicator>().ToArray())
            // Egasi (yashirin oyna) siljimaydi: aks holda uning boshqa oynalari ham ko'chishi mumkin.
            if (badge.IsHandleCreated)
                SetWindowPos(badge.Handle, -1 /* HWND_TOPMOST */, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate | SwpNoOwnerZOrder);
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    void IRecordingIndicator.Close()
    {
        MarkLost("api");
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            try { BeginInvoke(Close); }
            catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException) { }
        }
        else Close();
    }

    internal static bool IsTopmost(nint window) => (GetWindowLongPtrW(window, GwlExStyle) & WsExTopmost) != 0;

    private const int GwlExStyle = -20, WsExTopmost = 0x8, HwndTopmost = -1, SwpNomove = 0x2, SwpNosize = 0x1, SwpNoactivate = 0x10;

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    private static partial nint GetWindowLongPtrW(nint window, int index);
}
