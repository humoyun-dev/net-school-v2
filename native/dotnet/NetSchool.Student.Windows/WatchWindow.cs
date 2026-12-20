using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

internal sealed class WatchWindow : Form
{
    private readonly WatchFrames frames;
    private bool registered;

    internal WatchWindow(WatchFrames frames)
    {
        this.frames = frames;
        Text = "O‘qituvchi namoyishi";
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(960, 580);
        MinimumSize = new Size(320, 200);
        var close = new Button { Text = "Namoyishni yopish (Esc)", Dock = DockStyle.Top, AutoSize = true };
        close.Click += (_, _) => Close();
        CancelButton = close;
        Controls.Add(new VideoSurface(frames) { Dock = DockStyle.Fill });
        Controls.Add(close);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        registered = WTSRegisterSessionNotification(Handle, 0);
        if (!registered) frames.Stop("Windows sessiyasini kuzatib bo‘lmadi.");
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
        frames.Stop("Namoyish yopildi.");
        base.OnFormClosing(e);
    }

    protected override void WndProc(ref Message m)
    {
        // WM_WTSSESSION_CHANGE: mahalliy/RDP uzilishi, logoff yoki qulf. Qayta kirish oynani ochmaydi.
        if (m.Msg == 0x02B1 && m.WParam.ToInt64() is 0x2 or 0x4 or 0x6 or 0x7)
        {
            frames.Stop("Windows sessiyasi qulflandi yoki uzildi.");
            Close();
            return;
        }
        base.WndProc(ref m);
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("wtsapi32.dll", ExactSpelling = true)]
    private static extern bool WTSRegisterSessionNotification(IntPtr window, uint flags);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("wtsapi32.dll", ExactSpelling = true)]
    private static extern bool WTSUnRegisterSessionNotification(IntPtr window);
}
