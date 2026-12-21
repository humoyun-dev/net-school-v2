using System.Diagnostics;
using System.Runtime.InteropServices;
using NetSchool.Student.Windows;

internal static class WindowCheck
{
    [STAThread]
    private static int Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var started = new TaskCompletionSource<(Action<int, int, byte[]> Present, CancellationToken Token)>();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var form = new StudentForm((present, token) =>
        {
            started.SetResult((present, token));
            return release.Task;
        });
        int result = 1;
        form.Shown += async (_, _) =>
        {
            try
            {
                var open = (Button)form.AcceptButton!;
                foreach (var why in new[] { "yopish", "Escape", "qulf", "RDP", "konsol", "uzilish", "jimlik" })
                {
                    started = new(TaskCreationOptions.RunContinuationsAsynchronously);
                    release = new(TaskCreationOptions.RunContinuationsAsynchronously);
                    open.PerformClick();
                    var (present, token) = await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
                    var viewer = form.OwnedForms.OfType<WatchWindow>().Single();
                    viewer.ClientSize = new Size(720, 600);
                    var surface = viewer.Controls.OfType<VideoSurface>().Single();
                    var (width, height) = why == "Escape" ? (1920, 1080) : (1280, 720);
                    var pixels = TwoColorFrame(width, height);
                    await Task.Run(() => present(width, height, pixels));
                    using (var drawn = new Bitmap(surface.Width, surface.Height))
                    {
                        surface.DrawToBitmap(drawn, surface.ClientRectangle);
                        var upper = drawn.GetPixel(surface.Width / 2, surface.Height / 3);
                        var lower = drawn.GetPixel(surface.Width / 2, 2 * surface.Height / 3);
                        if (upper.R < 240 || upper.G > 5 || upper.B > 5 ||
                            lower.B < 240 || lower.G > 5 || lower.R > 5 ||
                            drawn.GetPixel(surface.Width / 2, 0).ToArgb() != Color.Black.ToArgb())
                            throw new Exception("Sintetik BGRA kadr yoki tomonlar nisbati noto‘g‘ri.");
                    }

                    if (why == "uzilish") release.SetException(new IOException("Sinov uzilishi"));
                    else if (why == "yopish") viewer.CancelButton!.PerformClick();
                    else if (why == "Escape")
                    {
                        var key = Message.Create(viewer.Handle, 0x0100, (nint)Keys.Escape, 0);
                        viewer.PreProcessMessage(ref key);
                    }
                    else if (why != "jimlik")
                        SendMessageW(viewer.Handle, 0x02B1, why switch { "qulf" => 7, "RDP" => 4, _ => 2 }, 0);
                    await Until(() => token.IsCancellationRequested && viewer.IsDisposed, why == "jimlik" ? 25 : 5);
                    if (!release.Task.IsCompleted && open.Enabled)
                        throw new Exception("Eski sessiya tugamasdan yangi sessiya ochildi.");
                    present(width, height, pixels);
                    release.TrySetResult();
                    await Until(() => open.Enabled);
                }
                result = 0;
                Console.WriteLine("WinForms kadr, yopish, sessiya almashishi va uzilishdan o‘tdi.");
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); }
            finally { release.TrySetResult(); form.Close(); }
        };
        Application.Run(form);
        return result;
    }

    private static byte[] TwoColorFrame(int width, int height)
    {
        var pixels = new byte[width * height * 4];
        var colors = MemoryMarshal.Cast<byte, uint>(pixels.AsSpan());
        // Windows BGRA: dekoder har pikselga alfa 255 qo‘yadi. Tepa qizil, past ko‘k.
        colors[..(colors.Length / 2)].Fill(0xffff0000);
        colors[(colors.Length / 2)..].Fill(0xff0000ff);
        return pixels;
    }

    private static async Task Until(Func<bool> condition, int seconds = 5)
    {
        var elapsed = Stopwatch.StartNew();
        while (!condition())
        {
            if (elapsed.Elapsed > TimeSpan.FromSeconds(seconds)) throw new TimeoutException("Oyna holati o‘zgarmadi.");
            await Task.Delay(10);
        }
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);
}
