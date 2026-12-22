using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

// Yozuv ko'rsatkichi ("Ekraningiz yozib olinmoqda"): yuqori o'ng burchakda 300x46, eng ustki, fokus olmaydi va sichqonchani o'tkazadi
// (ostidagi tugmalarni bosishga xalaqit bermaydi). Kadr olish ko'rsatkich chizilib tasdiqlangandan keyingina boshlanadi
// (`RenderConfirm`) va ko'rsatkich yo'qolsa darhol to'xtaydi (`IsShownNow`: boshqa ipdan chaqirilishi mumkin).
internal interface IRecordingIndicator
{
    // Oyna ochiladi, birinchi chizish tasdiqlanadi (`RenderConfirm`). Tasdiq bo'lmasa (muddat, yopilish, bekor qilish) `false`.
    Task<bool> ShowAsync(CancellationToken ct);

    // Hozir ko'rinib turibdimi (har kadrdan oldin tekshiriladi, UI ipidan tashqari ham xavfsiz).
    bool IsShownNow();

    // Qaytarib bo'lmaydigan yopilish: foydalanuvchi yoki tizim ko'rsatkichni yopdi.
    void Close();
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
        VisibleChanged += (_, _) => { if (!Visible && IsHandleCreated) lost = true; };
        Resize += (_, _) => { if (WindowState == FormWindowState.Minimized) lost = true; };
        FormClosed += (_, _) => lost = true;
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

    public bool IsShownNow()
    {
        var h = handle;
        if (lost || h == 0 || !RenderConfirm.IsWindowVisible(h) || RenderConfirm.IsIconic(h)) return false;
        Rectangle area;
        lock (boundsGate) area = bounds;
        return Screen.AllScreens.Any(screen => screen.Bounds.IntersectsWith(area));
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
        lost = true;
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            try { BeginInvoke(Close); }
            catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException) { }
        }
        else Close();
    }
}
