using System.Globalization;
using System.Text;
using NetSchool.Device;
using NetSchool.Device.Ipc;

namespace NetSchool.Student.Windows;

// Qisqa bildirishnoma ("o'qituvchi fayl yubordi", "diskda joy yo'q", topshiriq natijasi): ekran pastki o'ng burchagida, fokusni olmaydi, 8 s dan
// keyin yoki bosilganda yopiladi. Matn faqat `Label.Text` orqali beriladi.
internal sealed class NoticeWindow : Form
{
    internal static readonly TimeSpan Lifetime = TimeSpan.FromSeconds(8);
    private const int MaxOpen = 4;
    private const int MaxName = 120;
    private static readonly List<NoticeWindow> Open = [];

    private readonly System.Windows.Forms.Timer closer = new() { Interval = (int)Lifetime.TotalMilliseconds };

    private NoticeWindow(string text)
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = Theme.Border;
        Padding = new Padding(1);
        var label = Theme.Label(text, size: 10f);
        label.MaximumSize = new Size(340, 0);
        label.Margin = new Padding(0);
        var inner = new FlowLayoutPanel
        {
            AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, BackColor = Theme.Back, Padding = new Padding(14), WrapContents = false,
        };
        inner.Controls.Add(label);
        Controls.Add(inner);
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Body = label;
        label.Click += (_, _) => Close();
        inner.Click += (_, _) => Close();
        closer.Tick += (_, _) => Close();
    }

    internal Label Body { get; }

    protected override bool ShowWithoutActivation => true;

    // Boshqa oynalarning ustida bosilib, fokusni olib qo'ymasligi uchun (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW).
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= 0x0800_0000 | 0x0000_0080;
            return cp;
        }
    }

    // Bildirishnoma matni; `name` o'qituvchi/fayl tizimidan keladi: boshqaruv va yo'nalish belgilari olib tashlanadi, uzunligi cheklanadi.
    internal static string Describe(Strings strings, NoticeMessage notice) => notice.Kind switch
    {
        NoticeKind.FileReceived => strings.Format("fileReceived", DisplayName(notice.Name)),
        NoticeKind.DiskFull => strings["fileDiskFull"],
        NoticeKind.Submitted => Named(strings["fileSubmitted"], notice.Name),
        NoticeKind.SubmitFailed => Named(strings["fileSubmitFailed"], notice.Name),
        NoticeKind.SubmitLessonEnded => Named(strings["fileSubmitLessonEnded"], notice.Name),
        _ => "",
    };

    // Topshiriq natijasi qaysi faylniki ekanini aytadi.
    internal static string Named(string text, string? name) => DisplayName(name) is { Length: > 0 } shown ? $"{text} ({shown})" : text;

    internal static string DisplayName(string? name)
    {
        // Belgi (rune) bo'yicha: surrogat juftligi o'rtasidan kesilmaydi.
        var clean = new StringBuilder();
        var count = 0;
        foreach (var rune in (name ?? "").EnumerateRunes())
        {
            if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator
                or UnicodeCategory.ParagraphSeparator or UnicodeCategory.OtherNotAssigned or UnicodeCategory.PrivateUse or UnicodeCategory.Surrogate) continue;
            if (count++ == MaxName) return clean + "…";
            clean.Append(rune.ToString());
        }
        return clean.ToString();
    }

    // Eng ko'pi MaxOpen ta: eskisi yopiladi. Har biri oldingisining tepasida.
    internal static NoticeWindow Show(Strings strings, NoticeMessage notice) => Show(Describe(strings, notice));

    internal static NoticeWindow Show(string text)
    {
        var window = new NoticeWindow(text);
        while (Open.Count >= MaxOpen)
        {
            var oldest = Open[0];
            Open.RemoveAt(0);
            oldest.Close();
        }
        window.Place();
        Open.Add(window);
        window.FormClosed += (_, _) => Open.Remove(window);
        window.Show();
        window.closer.Start();
        return window;
    }

    private void Place()
    {
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1024, 768);
        var size = GetPreferredSize(Size.Empty);
        var top = area.Bottom - 16;
        foreach (var other in Open) top = Math.Min(top, other.Top - 8);
        Location = new Point(area.Right - size.Width - 16, Math.Max(area.Top, top - size.Height));
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) closer.Dispose();
        base.Dispose(disposing);
    }
}
