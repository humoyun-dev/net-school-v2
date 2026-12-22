namespace NetSchool.Student.Windows;

// O'qituvchi xabari: har xabar alohida, eng ustki oynada (Companion `showMessage`: 480x260, markazda, 30 s dan keyin yopiladi).
// Matn faqat `Label.Text` orqali beriladi. Oyna fokusni olmaydi: o'quvchi yozayotgan paytda tasodifiy Enter xabarni yopib yubormasin.
internal sealed class MessageWindow : Form
{
    internal static readonly TimeSpan AutoClose = TimeSpan.FromSeconds(30);

    private readonly System.Windows.Forms.Timer closer = new() { Interval = (int)AutoClose.TotalMilliseconds };

    internal MessageWindow(Strings strings, string text)
    {
        Text = strings["messageTitle"];
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MinimizeBox = false;
        MaximizeBox = false;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(480, 260);
        BackColor = Theme.Back;
        ForeColor = Theme.Fore;
        var title = Theme.Label(strings["messageTitle"], size: 12f, bold: true);
        // Matn sig'masa aylantiriladi: kesilgan matn uchun `rendered{ok:true}` yuborilmasin.
        Body = Theme.Label(text, size: 13f);
        Body.MaximumSize = new Size(420, 0);
        Scroller = new Panel { Dock = DockStyle.Fill, AutoScroll = true, BackColor = Theme.Back };
        Scroller.Controls.Add(Body);
        var ok = Theme.PushButton(strings["messageOk"], primary: true);
        ok.Anchor = AnchorStyles.Right;
        ok.Click += (_, _) => Close();
        CancelButton = ok;
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3, Padding = new Padding(20), BackColor = Theme.Back,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.Controls.Add(title, 0, 0);
        layout.Controls.Add(Scroller, 0, 1);
        layout.Controls.Add(ok, 0, 2);
        Controls.Add(layout);
        closer.Tick += (_, _) => Close();
    }

    // Tasdiqlanadigan matn yorlig'i.
    internal Label Body { get; }

    internal Panel Scroller { get; }

    protected override bool ShowWithoutActivation => true;

    // Chizish tasdiqlangach 30 s hisoblanadi.
    internal void StartAutoClose() => closer.Start();

    protected override void Dispose(bool disposing)
    {
        if (disposing) closer.Dispose();
        base.Dispose(disposing);
    }

    // Oyna ochiladi, chizilishi tasdiqlanadi. Tasdiq kelmasa (muddat, yopilish, kichraytirish) oyna yopiladi.
    internal static async Task<bool> PresentAsync(Strings strings, string text, TimeSpan ttl, CancellationToken ct)
    {
        var window = new MessageWindow(strings, text);
        try
        {
            window.Show();
            var shown = await RenderConfirm.WaitAsync(window, window.Body, ttl, ct);
            if (shown) window.StartAutoClose();
            else window.Close();
            return shown;
        }
        catch
        {
            window.Close();
            throw;
        }
    }
}
