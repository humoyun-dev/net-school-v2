namespace NetSchool.Student.Windows;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new StudentForm(StudentWatchSession.RunAsync));
    }
}

internal sealed class StudentForm : Form
{
    private readonly Button open = new() { Text = "O‘qituvchi namoyishini ochish", AutoSize = true };
    private readonly Label status = new() { AutoSize = true };
    private WatchWindow? active;
    private bool exiting;

    internal StudentForm(Func<Action<int, int, byte[]>, CancellationToken, Task> runSession)
    {
        Text = "NetSchool · Talaba";
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        var layout = new FlowLayoutPanel
        {
            AutoSize = true, FlowDirection = FlowDirection.TopDown, Padding = new Padding(16), WrapContents = false
        };
        layout.Controls.Add(open);
        layout.Controls.Add(status);
        Controls.Add(layout);
        AcceptButton = open;
        open.Click += async (_, _) => await OpenShowAsync(runSession);
    }

    private async Task OpenShowAsync(Func<Action<int, int, byte[]>, CancellationToken, Task> runSession)
    {
        if (active != null) return;
        await using var frames = new WatchFrames();
        using var viewer = new WatchWindow(frames);
        active = viewer;
        open.Enabled = false;
        try
        {
            status.Text = "Namoyish oynasi ochiq.";
            viewer.Show(this);
            var worker = Task.Run(async () =>
            {
                try
                {
                    frames.Token.ThrowIfCancellationRequested();
                    await runSession(frames.Present, frames.Token).ConfigureAwait(false);
                    frames.Stop("Namoyish tugadi.");
                }
                catch (OperationCanceledException) when (frames.Token.IsCancellationRequested) { }
                catch (Exception) { frames.Stop("Namoyish mavjud emas yoki ulanish uzildi."); }
            });
            status.Text = await frames.Ended;
            if (!viewer.IsDisposed) viewer.Close();
            await worker;
        }
        finally
        {
            active = null;
            open.Enabled = true;
            if (exiting) Close();
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (active != null)
        {
            exiting = true;
            e.Cancel = true;
            if (!active.IsDisposed) active.Close();
        }
        base.OnFormClosing(e);
    }
}
