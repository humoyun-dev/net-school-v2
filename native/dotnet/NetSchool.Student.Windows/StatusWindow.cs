using System.Globalization;
using NetSchool.Device;
using NetSchool.Device.Ipc;

namespace NetSchool.Student.Windows;

// Holat oynasi (Companion `renderer/status.ts`): hub holati, dars, overlay darajasi, miniatura va yozuv, yordam va topshiriq tugmalari.
// UI hech narsani o'zi hal qilmaydi: ko'rsatilgani xizmat yuborgan oxirgi holat. Yordam tugmasi bosilganda holat o'zgarmaydi,
// faqat so'rov yuboriladi; xizmat holatni qaytargach ko'rinish o'zgaradi. Tasdiq `HelpTimeout` ichida kelmasa (xizmat
// so'rovni tashlagan, hub xato bergan) `helpFailed` ko'rsatiladi va tugma qayta bosiladigan bo'ladi.
internal sealed class StatusWindow : Form
{
    internal static TimeSpan HelpTimeout { get; set; } = TimeSpan.FromSeconds(15);

    private readonly Strings strings;
    private readonly Func<HelpAction, Task<bool>> sendHelp;
    private readonly FlowLayoutPanel column = new()
    {
        AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FlowDirection = FlowDirection.TopDown, WrapContents = false,
        Padding = new Padding(20), BackColor = Theme.Back,
    };
    private readonly System.Windows.Forms.Timer helpTimer = new();
    private AgentStatus? status;
    private bool linked;
    private string notice = "";
    // Doimiy izoh (band Ctrl+Alt+Y): yordam tugmasi va holat o'zgarishlari uni o'chirmaydi.
    private string hint = "";
    private EnrollmentIssue? enrollment;
    // Yuborilgan, lekin holatda hali ko'rinmagan yordam amali.
    private HelpAction? pending;
    private bool closing;
    // Tanlangan faylni xizmatga beradi (null: topshiriq tugmasi yo'q).
    private readonly Func<string, Guid, Task<bool>>? submit;
    private bool submitting;
    // Topshiriq natijalari alohida qatorlarda: keyingi muvaffaqiyat xatoni almashtirmaydi. Joy tugasa avval muvaffaqiyatlar chiqariladi.
    private const int MaxResults = 5;
    private readonly List<(string Text, bool Failed)> results = [];

    // Topshiriq faylini tanlash (sinov almashtiradi). null: bekor qilindi.
    internal Func<Form, string?> PickFile = owner =>
    {
        using var dialog = new OpenFileDialog { CheckFileExists = true, Multiselect = false };
        return dialog.ShowDialog(owner) == DialogResult.OK ? dialog.FileName : null;
    };

    internal StatusWindow(Strings strings, Func<HelpAction, Task<bool>> sendHelp, Func<string, Guid, Task<bool>>? submit = null)
    {
        this.strings = strings;
        this.sendHelp = sendHelp;
        this.submit = submit;
        Text = strings["statusTitle"];
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MinimizeBox = false;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Theme.Back;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        MinimumSize = new Size(380, 0);
        Controls.Add(column);
        helpTimer.Interval = (int)HelpTimeout.TotalMilliseconds;
        helpTimer.Tick += (_, _) => HelpTimedOut();
        Render();
    }

    // Sinov uchun: ko'rinib turgan har qator matni (yorliqlar va tugma, qator ichidagilar ham).
    internal IEnumerable<string> Texts => Flatten(column).Where(c => c is Label or Button).Select(c => c.Text);

    // Yordam tugmasi (birinchi tugma) va topshiriq tugmasi.
    internal Button? ActionButton => Flatten(column).OfType<Button>().FirstOrDefault();

    internal Button? SubmitButton => Flatten(column).OfType<Button>().FirstOrDefault(b => b.Text == strings["fileSend"]);

    private static IEnumerable<Control> Flatten(Control root) =>
        root.Controls.Cast<Control>().SelectMany(c => new[] { c }.Concat(Flatten(c)));

    internal bool HelpPending => pending != null;

    // Xizmatdan holat keldi (UI oqimida).
    internal void Apply(AgentStatus next)
    {
        // Yordam holati o'zgarsa eski "yuborib bo'lmadi" xatosi eskirgan.
        if (status != null && (status.Help != null) != (next.Help != null) && notice == strings["helpFailed"]) notice = "";
        status = next;
        enrollment = null;
        if (pending is { } action && (next.Help != null) == (action == HelpAction.Raise))
        {
            pending = null;
            helpTimer.Stop();
            notice = "";
        }
        Render();
    }

    // Xizmatga ulanish o'rnatildi yoki uzildi. Uzilganda oxirgi holat eskirgan hisoblanadi.
    internal void SetLinked(bool up)
    {
        linked = up;
        if (!up)
        {
            status = null;
            enrollment = null;
            pending = null;
            helpTimer.Stop();
        }
        Render();
    }

    internal void SetNotice(string text)
    {
        notice = text;
        Render();
    }

    internal void AddResult(string text, bool failed)
    {
        results.Add((text, failed));
        if (results.Count > MaxResults) results.RemoveAt(Math.Max(0, results.FindIndex(r => !r.Failed)));
        Render();
    }

    internal void SetHint(string text)
    {
        hint = text;
        Render();
    }

    // Agent ishga tushmadi: holat kelmaguncha shu sabab ko'rsatiladi.
    internal void SetEnrollment(EnrollmentIssue issue)
    {
        if (status != null) return;
        enrollment = issue;
        Render();
    }

    internal void Reveal()
    {
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        BringToFront();
    }

    // Yopilganda yashirinadi: Ctrl+Alt+Y qayta ochadi.
    internal void Quit()
    {
        closing = true;
        Close();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!closing && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
        }
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) helpTimer.Dispose();
        base.Dispose(disposing);
    }

    private async void HelpClicked(HelpAction action)
    {
        if (pending != null) return;
        pending = action;
        notice = "";
        Render();
        bool sent;
        try { sent = await sendHelp(action); }
        catch (Exception) { sent = false; }
        if (IsDisposed) return;
        if (sent)
        {
            // Holat o'zgargunicha tugma o'chiq turadi (xizmat uni tashlab yuborishi mumkin).
            if (pending == action) helpTimer.Start();
            return;
        }
        pending = null;
        notice = strings["helpFailed"];
        Render();
    }

    private void HelpTimedOut()
    {
        helpTimer.Stop();
        pending = null;
        notice = strings["helpFailed"];
        Render();
    }

    private void Render()
    {
        SuspendLayout();
        column.SuspendLayout();
        foreach (var old in column.Controls.Cast<Control>().ToArray())
        {
            column.Controls.Remove(old);
            old.Dispose();
        }
        void Add(Control c) => column.Controls.Add(c);
        Add(Theme.Label(strings["statusTitle"], size: 13f, bold: true));
        if (!linked)
            AddHub(HubState.Connecting, strings["hubConnecting"]);
        else if (status is not { } s)
        {
            // Birinchi holat (yoki xizmatning "agent yo'q" sababi) kelguncha ro'yxatdan o'tgan kompyuter ham "ulanmoqda" ko'radi.
            if (enrollment == null) AddHub(HubState.Connecting, strings["hubConnecting"]);
            else Add(Wrap(Theme.Label(strings[enrollment == EnrollmentIssue.Broken ? "enrollmentBroken" : "notEnrolled"])));
        }
        else
            AddStatus(s);
        if (notice != "") Add(Wrap(Theme.Label(notice, muted: true, size: 8.5f)));
        foreach (var (text, failed) in results) Add(Wrap(Theme.Label(text, muted: !failed, size: 8.5f)));
        if (hint != "") Add(Wrap(Theme.Label(hint, muted: true, size: 8.5f)));
        column.ResumeLayout(true);
        ResumeLayout(true);
    }

    private void AddHub(HubState hub, string text)
    {
        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, BackColor = Theme.Back, Margin = new Padding(0) };
        var dot = Theme.Label("●");
        dot.ForeColor = Theme.Dot(hub);
        row.Controls.Add(dot);
        row.Controls.Add(Theme.Label(text));
        column.Controls.Add(row);
    }

    private void AddStatus(AgentStatus s)
    {
        AddHub(s.Hub, s.Hub switch
        {
            HubState.Online => strings["hubOnline"],
            HubState.Connecting => strings["hubConnecting"],
            HubState.Offline => strings["hubOffline"],
            HubState.TlsError => strings["hubTlsError"],
            HubState.Rejected => strings["hubRejected"],
            _ => strings["hubOffline"],
        });
        if (s.Hub != HubState.Online && s.LastSeenAt is { } seen)
            column.Controls.Add(Theme.Label($"{strings["hubLastSeen"]}: {DateTimeOffset.FromUnixTimeMilliseconds(seen).ToLocalTime().ToString("T", CultureInfo.CurrentUICulture)}", muted: true, size: 8.5f));
        column.Controls.Add(Theme.Label(s.LessonId != null ? strings["lessonActive"] : strings["lessonNone"]));
        if (s.Overlay.Locked)
        {
            column.Controls.Add(Wrap(Theme.Label(strings["overlayTitle"])));
            column.Controls.Add(Wrap(Theme.Label(strings[s.Enforcement == Enforcement.Hard ? "overlayNoteHard" : "overlayNote"], muted: true, size: 8.5f)));
        }
        if (s.Thumbnails == "on" && s.Hub == HubState.Online) column.Controls.Add(Theme.Label(strings["thumbnailsOn"], muted: true, size: 8.5f));
        else if (s.Thumbnails == "requires_permission") column.Controls.Add(Wrap(Theme.Label(strings["thumbnailsNeedPermission"], muted: true, size: 8.5f)));
        else if (s.Thumbnails == "unsupported") column.Controls.Add(Wrap(Theme.Label(strings["thumbnailsUnsupported"], muted: true, size: 8.5f)));
        switch (s.Recording)
        {
            case "on": column.Controls.Add(Theme.Label(strings["recordingOn"], muted: true, size: 8.5f)); break;
            case "uploading" or "buffering": column.Controls.Add(Theme.Label(strings["recordingUploading"], muted: true, size: 8.5f)); break;
            case "unsupported": column.Controls.Add(Wrap(Theme.Label(strings["recordingUnsupported"], muted: true, size: 8.5f))); break;
        }
        if (s.LessonId == null) return;
        if (s.Help != null) column.Controls.Add(Theme.Label(strings["helpSent"]));
        var action = s.Help != null ? HelpAction.Withdraw : HelpAction.Raise;
        var button = Theme.PushButton(strings[action == HelpAction.Raise ? "helpRaise" : "helpWithdraw"], primary: action == HelpAction.Raise);
        button.Enabled = pending == null;
        button.Click += (_, _) => HelpClicked(action);
        column.Controls.Add(button);
        if (submit == null) return;
        var lesson = s.LessonId.Value;
        var send = Theme.PushButton(strings["fileSend"], primary: false);
        send.Enabled = !submitting;
        send.Click += (_, _) => SubmitClicked(lesson);
        column.Controls.Add(send);
    }

    // Dars tugma bosilgan paytdagisi: dialog ochiq turganda holat o'zgarsa ham topshiriq boshqa darsga o'tmaydi.
    private async void SubmitClicked(Guid lesson)
    {
        if (submitting || submit == null) return;
        submitting = true;
        Render();
        bool? ok = null;
        string? picked = null;
        try
        {
            if (PickFile(this) is { } path)
            {
                picked = Path.GetFileName(path);
                ok = await submit(path, lesson);
            }
        }
        catch (Exception) { ok = false; }
        if (IsDisposed) return;
        submitting = false;
        if (ok is { } queued) notice = queued ? strings["fileQueued"] : "";
        if (ok == false) AddResult(NoticeWindow.Named(strings["fileSubmitFailed"], picked), failed: true);
        else Render();
    }

    private static Label Wrap(Label label)
    {
        label.MaximumSize = new Size(340, 0);
        return label;
    }
}
