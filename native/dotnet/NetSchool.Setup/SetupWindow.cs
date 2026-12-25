using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Microsoft.Win32;
using NetSchool.Setup.Preflight;

namespace NetSchool.Setup;

// Talaba o'rnatuvchisi oynasi. O'rnatishning o'zi buyruq satridagi bir qadamli yo'l bilan bir xil (`Program.Execute`): oyna faqat
// manzil, kod, kompyuter nomi va diskni so'raydi, xabarlarini ko'rsatadi.
internal sealed class SetupWindow : Form
{
    private readonly TextBox _hub = new() { Dock = DockStyle.Fill, PlaceholderText = "https://10.10.0.50" };
    private readonly TextBox _token = new() { Dock = DockStyle.Fill, UseSystemPasswordChar = true, PlaceholderText = "nse_… yoki nsk_…" };
    private readonly TextBox _name = new() { Dock = DockStyle.Fill, MaxLength = 15, PlaceholderText = "masalan LAB404-02" };
    private readonly CheckBox _again = new() { AutoSize = true, Text = "Boshqa hubga yoki xonaga qayta ulash (yangi kod kerak)" };
    private readonly RadioButton _c = new() { AutoSize = true }, _d = new() { AutoSize = true };
    private readonly Button _install = new() { AutoSize = true, Text = "O‘rnatish", Padding = new Padding(16, 6, 16, 6) };
    private readonly Button _close = new() { AutoSize = true, Text = "Yopish", Padding = new Padding(16, 6, 16, 6) };
    private readonly ProgressBar _progress = new() { Dock = DockStyle.Fill, Style = ProgressBarStyle.Marquee, Visible = false };
    private readonly Label _status = new() { AutoSize = true, MaximumSize = new Size(560, 0) };
    private readonly TextBox _log = new() { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Height = 150, TabStop = false };
    private readonly TableLayoutPanel _fields = new() { Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 2 };
    private readonly Label _found = new() { AutoSize = true, MaximumSize = new Size(560, 0), Margin = new Padding(3, 4, 3, 12) };
    private readonly (string? Hub, string? Token)? _settings;
    private readonly string? _ca;
    private bool _enrolled;
    private Guid? _device;
    private string _savedHub = "";
    private bool _busy;
    private int _result = 1602;

    // Windows qayta yongandan keyingi nom: hali kuchga kirmagan yangi nom ko'rinmay, ustidan eskisi yozilib ketmasin.
    private static readonly string Current = Registry.GetValue(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName", "ComputerName", null) as string ?? Environment.MachineName;

    // Administrator huquqi bo'lmasa Windows so'rovi bilan qayta ochiladi.
    internal static int Run()
    {
        if (!Program.IsAdministrator())
        {
            try
            {
                using var elevated = Process.Start(new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = true, Verb = "runas" });
                elevated?.WaitForExit();
                return elevated?.ExitCode ?? 1;
            }
            catch (Win32Exception e) when (e.NativeErrorCode == 1223) { return 1602; } // foydalanuvchi rad etdi
        }
        ApplicationConfiguration.Initialize();
        using var window = new SetupWindow();
        Application.Run(window);
        return window._result;
    }

    private SetupWindow()
    {
        SuspendLayout();
        Text = $"{PackageRole.Product} · O‘rnatish";
        Font = new Font("Segoe UI", 10);
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(600, 580);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;

        var folder = Path.GetDirectoryName(Environment.ProcessPath)!;
        _settings = SetupOptions.ReadSettings(Path.Combine(folder, SetupOptions.SettingsFile));
        _ca = File.Exists(Path.Combine(folder, "hub-ca.pem")) ? Path.Combine(folder, "hub-ca.pem") : null;
        _token.Text = _settings?.Token ?? "";

        _again.CheckedChanged += (_, _) => Connection();
        Inspect();
        // Bu sertifikat Windows'ning ishonchli ildizlariga qo'shiladi: administrator uni ko'rib tursin.
        if (_ca != null || Release.HubCa(Release.Hub) != null) _log.Text = Certificate(_ca);
        Disk(_c, "C", " (Windows diski)");
        Disk(_d, "D", " (tavsiya qilinadi)");
        // Yangilashda avvalgi tanlov turadi; tasodifan boshqa diskka o'tib ketmasin.
        var drive = "D";
        try { drive = File.ReadAllText(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "service", "recording-drive")).Trim(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        (_d.Enabled && drive != "C" ? _d : _c).Checked = true;

        _fields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        _fields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        Row("Hub manzili", _hub);
        Row("Xona kodi", _token);
        Row("Kompyuter nomi", _name);
        Row("", new Label { AutoSize = true, MaximumSize = new Size(420, 0), ForeColor = SystemColors.GrayText,
            Text = $"Hozirgi nomi: {Current}. Har kompyuterga boshqa nom bering. Nomi o‘zgarsa, oxirida Windows qayta yoqiladi." });
        Row("", _again);
        Row("Videolar diski", _d);
        Row("", _c);

        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft };
        buttons.Controls.AddRange([_close, _install]);
        var page = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(20), ColumnCount = 1 };
        // Qatorlar raqam bilan: jadval ko'rinmaydigan boshqaruvni tashlab, keyingilarini surib yuboradi.
        Control[] rows =
        [
            new Label { AutoSize = true, Font = new Font("Segoe UI Semibold", 16), Text = PackageRole.Product },
            _found,
            _fields, _progress, _status, _log, buttons,
        ];
        for (var i = 0; i < rows.Length; i++)
        {
            page.RowStyles.Add(rows[i] == _log ? new RowStyle(SizeType.Percent, 100) : new RowStyle(SizeType.AutoSize));
            page.Controls.Add(rows[i], 0, i);
        }
        Controls.Add(page);
        ResumeLayout(false);
        PerformAutoScale();
        PerformLayout();

        AcceptButton = _install;
        _install.Click += async (_, _) =>
        {
            if (_result == 3010) Restart();
            else await InstallAsync();
        };
        _close.Click += (_, _) => Close();
        // Yarmida yopilsa kompyuter chala qoladi.
        FormClosing += (_, e) => e.Cancel = _busy && e.CloseReason == CloseReason.UserClosing;
    }

    private void Inspect()
    {
        try
        {
            var machine = StudentMachine.Inspect(replaceUntrusted: true);
            _enrolled = machine.Profile.State == ProfileState.Installed;
            if (machine.Profile.DeviceId != _device) _again.Checked = false; // qayta ulash bajarilgan
            _device = machine.Profile.DeviceId;
            _savedHub = machine.Profile.Hub ?? "";
            _found.Text = StudentMachine.LegacyPresent(machine) ? "Eski NetSchool topildi: yangisi tayyor bo‘lgach o‘zi olib tashlanadi. Videolar saqlanadi."
                : _enrolled ? "Bu kompyuter avval hubga ulangan. Yangi versiya eskisining o‘rniga o‘rnatiladi, ulanish va videolar saqlanadi."
                : "Kompyuterga NetSchool o‘rnatiladi va hubga ulanadi.";
            _install.Enabled = true;
        }
        catch (Exception e)
        {
            _found.Text = e.Message;
            _install.Enabled = false;
        }
        _again.Visible = _enrolled;
        Connection();
    }

    private void Connection()
    {
        var connect = !_enrolled || _again.Checked;
        _hub.Enabled = _token.Enabled = _name.Enabled = connect;
        // Yangi kompyuterda bo'sh turadi: bitta diskdan ko'chirilganlarning hammasida nom bir xil, uni odam tanlashi kerak.
        if (_name.Text.Length == 0 && (_enrolled || !Current.Equals(Environment.MachineName, StringComparison.OrdinalIgnoreCase))) _name.Text = Current;
        // Qayta ulash: sozlama faylidagi hub taklif qilinadi.
        if (!connect) _hub.Text = _savedHub;
        else if (_hub.Text.Length == 0 || _hub.Text == _savedHub) _hub.Text = _settings?.Hub ?? (Release.Hub.Length > 0 ? Release.Hub : _savedHub);
    }

    // `path` — Setup yonidagi fayl; null — Setup ichidagisi.
    private static string Certificate(string? path)
    {
        try
        {
            using var ca = path != null ? X509CertificateLoader.LoadCertificateFromFile(path) : X509CertificateLoader.LoadCertificate(Release.HubCa(Release.Hub)!);
            return $"Hub sertifikati: {ca.Subject}{Environment.NewLine}SHA-256: {ca.GetCertHashString(HashAlgorithmName.SHA256)}{Environment.NewLine}" +
                "Ulanishda u Windows’ning ishonchli sertifikatlariga qo‘shiladi.";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException) { return $"Hub sertifikati o‘qilmadi: {e.Message}"; }
    }

    private void Row(string label, Control control)
    {
        // Qator raqam bilan: ko'rinmaydigan boshqaruv keyingilarini surib yubormasin.
        var row = _fields.RowCount++;
        _fields.Controls.Add(new Label { AutoSize = true, Text = label, Margin = new Padding(3, 7, 12, 3) }, 0, row);
        _fields.Controls.Add(control, 1, row);
    }

    private static void Disk(RadioButton button, string letter, string note)
    {
        try
        {
            var drive = new DriveInfo(letter);
            button.Enabled = drive is { IsReady: true, DriveType: DriveType.Fixed, DriveFormat: "NTFS" };
            button.Text = button.Enabled ? $"{letter}: — {drive.AvailableFreeSpace >> 30} GB bo‘sh{note}" : $"{letter}: — yaroqsiz (doimiy NTFS disk emas)";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            button.Enabled = false;
            button.Text = $"{letter}: — o‘qib bo‘lmadi";
        }
    }

    private async Task InstallAsync()
    {
        var connect = !_enrolled || _again.Checked;
        var ca = connect ? _ca : null;
        var token = _token.Text.Trim();
        // Foydalanuvchi "10.10.0.50" deb yozishi mumkin.
        var hub = _hub.Text.Trim().TrimEnd('/');
        if (hub.Length > 0 && !hub.Contains("://", StringComparison.Ordinal)) hub = "https://" + hub;
        if (!Uri.TryCreate(hub, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo.Length != 0) { Say("Hub manzilini yozing, masalan https://10.10.0.50", error: true); return; }
        if (connect && token.Length == 0) { Say("Xona kodini yozing: panelda Kompyuterlar → Kompyuter qo‘shish.", error: true); return; }
        var name = _name.Text.Trim();
        if (connect && !SetupOptions.ValidName(name) && !name.Equals(Current, StringComparison.OrdinalIgnoreCase)) { Say("Kompyuter nomini yozing: 15 belgigacha lotin harfi, raqam va chiziqcha, masalan LAB404-02.", error: true); return; }

        var options = new SetupOptions(false, uri.GetLeftPart(UriPartial.Authority), connect ? token : null, ca, Force: _enrolled && connect, NoMeshAgent: false, Quiet: false)
        {
            Recordings = _d.Checked ? "D" : "C", ReplaceLegacy = true, Name = connect ? name : null,
        };
        _busy = true;
        _fields.Enabled = _install.Enabled = _close.Enabled = false;
        _progress.Visible = true;
        _log.Clear();
        Say("O‘rnatilmoqda, bir necha daqiqa kuting…");
        using var output = new LogWriter(line =>
        {
            try { BeginInvoke(() => _log.AppendText(line + Environment.NewLine)); }
            catch (InvalidOperationException) { } // Windows o'chayotganda oyna yopilgan
        });
        Console.SetOut(output);
        Console.SetError(output);
        string? message;
        try { (_result, message) = await Task.Run(() => Program.Execute(options)); }
        catch (Exception e) { (_result, message) = (6, e.Message); }
        if (message != null) output.WriteLine(message);
        _busy = false;
        _progress.Visible = false;
        _close.Enabled = true;
        var done = _result is 0 or 1 or 3010;
        _install.Text = _result == 3010 ? "Hozir qayta yoqish" : "Qayta urinish";
        _install.Visible = !done || _result == 3010;
        _install.Enabled = _install.Visible;
        _fields.Enabled = !done;
        // Tasodifiy Enter kompyuterni qayta yoqib yubormasin.
        if (_result == 3010)
        {
            AcceptButton = null;
            _close.Focus();
        }
        // Yarmida to'xtagan urinish kompyuterni ulab bo'lgan bo'lishi mumkin: keyingisi kodni qayta so'ramasin.
        if (!done) Inspect();
        // Hub kompyuterni tanimadi (qayta qurilgan yoki kompyuter panelda chiqarilgan): faqat yangi kod yordam beradi.
        if (_result == 4 && _enrolled && !connect)
        {
            _again.Checked = true;
            _found.Text = "Hub bu kompyuterni tanimaydi. Yangi kodni yozib, qayta urining. Videolar saqlanadi.";
        }
        Say(SetupOptions.Outcome(_result), error: !done);
    }

    private void Restart()
    {
        Process.Start(Path.Combine(Environment.SystemDirectory, "shutdown.exe"), "/r /t 0")?.Dispose();
        Close();
    }

    private void Say(string text, bool error = false)
    {
        _status.ForeColor = error ? Color.Firebrick : SystemColors.ControlText;
        _status.Text = text;
    }

    // `Console` ga yozilgan qatorlar (Setup va xizmatning `setup` buyrug'i) oynaga chiqadi. `Console.SetOut` yozishni o'zi navbatga qo'yadi.
    private sealed class LogWriter(Action<string> line) : TextWriter
    {
        public override Encoding Encoding => Encoding.UTF8;
        public override void WriteLine(string? value) => line(value ?? "");
    }
}
