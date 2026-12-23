using System.Diagnostics;
using System.Runtime.InteropServices;
using NetSchool.Student.Windows;

internal static class WindowCheck
{
    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        return args switch
        {
            [] => WatchCheck(),
            ["--repaint"] => RepaintCheck(),
            ["--message"] => MessageChecks.Run(),
            ["--status"] => StatusChecks.Run(),
            ["--overlay"] => OverlayChecks.Run(),
            ["--overlay-exit"] => OverlayChecks.RunExit(),
            ["--capture"] => CaptureChecks.Run(),
            ["--recording"] => RecordingChecks.Run(),
            ["--show"] => ShowChecks.Run(),
            ["--present"] => PresentChecks.RunAsync(),
            ["--fake-media", var mode, var output] => PresentChecks.FakeMedia(mode, output),
            ["--files"] => FileUiChecks.Run(),
            ["--post", var window, var message, var wParam, var lParam] => OverlayChecks.Post([window, message, wParam, lParam]),
            ["--mutex"] => MutexChecks.RunAsync().GetAwaiter().GetResult(),
            // MutexChecks ishga tushiradigan "UI": ishlab chiqarishdagi `Program.Main` aynan shu buyruq qatori bilan.
            ["--student-main", var pipe] => NetSchool.Student.Windows.Program.Run(["--pipe", pipe], FakeService.ConnectorFor),
            ["--references"] => ReferenceChecks.Run(typeof(StudentApp).Assembly.Location),
            ["--references", var path] => ReferenceChecks.Run(path),
            _ => 2,
        };
    }

    // Ko'ruvchi oynasi (D04): kadr chiziladi, o'quvchi uni yopa olmaydi (Close, WM_CLOSE, SC_CLOSE/Alt+F4, kichraytirish, Esc), faqat Windows sessiyasining
    // qulfi, RDP/konsol uzilishi yoki `Release` yopadi. Xabarning o'ziga ishonilmaydi: haqiqiy sessiya holati so'raladi (`SessionState`).
    private static int WatchCheck()
    {
        using var form = new Form { ShowInTaskbar = false, Opacity = 0, StartPosition = FormStartPosition.Manual, Location = new Point(-2000, -2000) };
        int result = 1;
        form.Shown += async (_, _) =>
        {
            try
            {
                foreach (var why in new[] { "yopish urinishlari", "Escape", "soxta xabar", "qulf", "RDP", "konsol", "Release" })
                {
                    var locked = why is "qulf" or "RDP" or "konsol";
                    SessionState.Usable = () => !locked;
                    await using var frames = new WatchFrames();
                    using var viewer = new WatchWindow(frames, Strings.Russian);
                    viewer.Show(form);
                    var surface = viewer.Controls.OfType<VideoSurface>().Single();
                    CheckKit.Equal(surface.Text, Strings.Russian["showConnecting"], "birinchi kadrgacha matn o'quvchi tilida");
                    var (width, height) = why == "Escape" ? (1920, 1080) : (1280, 720);
                    var pixels = TwoColorFrame(width, height);
                    await Task.Run(() => frames.Present(width, height, pixels));
                    CheckKit.Require(viewer.Bounds == Screen.PrimaryScreen!.Bounds && viewer.TopMost && viewer.FormBorderStyle == FormBorderStyle.None && !viewer.ShowInTaskbar,
                        "oyna asosiy displeyni to'liq qoplaydi, eng ustda, chegarasiz va vazifalar panelida yo'q");
                    using (var drawn = new Bitmap(surface.Width, surface.Height))
                    {
                        surface.DrawToBitmap(drawn, surface.ClientRectangle);
                        // Sirt asl nisbatni saqlaydi: pastki va yuqori qismlar rangi, chetda qora.
                        var upper = drawn.GetPixel(surface.Width / 2, surface.Height / 3);
                        var lower = drawn.GetPixel(surface.Width / 2, 2 * surface.Height / 3);
                        if (upper.R < 240 || upper.G > 5 || upper.B > 5 ||
                            lower.B < 240 || lower.G > 5 || lower.R > 5)
                            throw new Exception("Sintetik BGRA kadr yoki tomonlar nisbati noto'g'ri.");
                    }

                    if (why == "yopish urinishlari")
                    {
                        const int WmClose = 0x0010, WmSysCommand = 0x0112;
                        SendMessageW(viewer.Handle, WmClose, 0, 0);
                        SendMessageW(viewer.Handle, WmSysCommand, 0xF060, 0);   // SC_CLOSE (Alt+F4)
                        SendMessageW(viewer.Handle, WmSysCommand, 0xF020, 0);   // SC_MINIMIZE
                        viewer.Close();
                        var altF4 = Message.Create(viewer.Handle, 0x0104, (nint)Keys.F4, 0x2000_0000);   // WM_SYSKEYDOWN, Alt
                        viewer.PreProcessMessage(ref altF4);
                        await Task.Delay(200);
                        CheckKit.Require(!viewer.IsDisposed && viewer.Visible && viewer.WindowState == FormWindowState.Normal && !frames.Token.IsCancellationRequested,
                            "WM_CLOSE, SC_CLOSE, SC_MINIMIZE, Close() va Alt+F4 oynani yopmaydi");
                        viewer.Release();
                    }
                    else if (why == "Escape")
                    {
                        var key = Message.Create(viewer.Handle, 0x0100, (nint)Keys.Escape, 0);
                        viewer.PreProcessMessage(ref key);
                        await Task.Delay(200);
                        CheckKit.Require(!viewer.IsDisposed && viewer.Visible && !frames.Token.IsCancellationRequested, "Esc oynani yopmaydi");
                        viewer.Release();
                    }
                    else if (why == "soxta xabar")
                    {
                        SendMessageW(viewer.Handle, 0x02B1, 7, 0);
                        await Task.Delay(200);
                        CheckKit.Require(!viewer.IsDisposed && viewer.Visible && !frames.Token.IsCancellationRequested,
                            "sessiya aslida qulflanmagan: soxta WM_WTSSESSION_CHANGE oynani yopmaydi");
                        viewer.Release();
                    }
                    else if (why == "Release") viewer.Release();
                    else SendMessageW(viewer.Handle, 0x02B1, why switch { "qulf" => 7, "RDP" => 4, _ => 2 }, 0);
                    await Until(() => frames.Token.IsCancellationRequested && viewer.IsDisposed);
                    frames.Present(width, height, pixels);
                }
                result = 0;
                Console.WriteLine("WinForms kadr, yopib bo'lmasligi va sessiya xabarlari o'tdi.");
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); }
            finally { form.Close(); }
        };
        Application.Run(form);
        return result;
    }

    private static int RepaintCheck()
    {
        var frames = new WatchFrames();
        using var viewer = new WatchWindow(frames, Strings.Uzbek);
        int result = 1;
        viewer.Shown += async (_, _) =>
        {
            try
            {
                var surface = viewer.Controls.OfType<VideoSurface>().Single();
                using var paint = new PaintProbe(surface);
                foreach (var (width, height) in new[] { (1280, 720), (1920, 1080) })
                {
                    var red = SolidFrame(width, height, 0xffff0000);
                    var blue = SolidFrame(width, height, 0xff0000ff);
                    var green = SolidFrame(width, height, 0xff00ff00);
                    await Task.Run(() => MeasureFrames(frames, paint, width, height, red, blue));

                    // UI navbati bandligida dekoder kadr berishda davom etadi.
                    // Xabarlar qayta ishlana boshlagandagi birinchi bo‘yoq eng so‘nggi (yashil) kadr bo‘lishi shart.
                    var firstPaint = paint.Expect(Color.Lime, firstOnly: true);
                    var burst = Task.Run(() =>
                    {
                        for (int n = 0; n < 63; n++) frames.Present(width, height, n % 2 == 0 ? red : blue);
                        frames.Present(width, height, green);
                    });
                    if (!burst.Wait(TimeSpan.FromSeconds(3))) throw new TimeoutException("Kadr uzatuvchi UI ni kutdi.");
                    await firstPaint.WaitAsync(TimeSpan.FromSeconds(3));
                    Console.WriteLine($"{width}x{height} burst=64 latest=ok");
                }
                result = 0;
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); }
            finally { viewer.Release(); }
        };
        try { Application.Run(viewer); }
        finally { frames.DisposeAsync().AsTask().GetAwaiter().GetResult(); }
        return result;
    }

    private static byte[] SolidFrame(int width, int height, uint argb)
    {
        var pixels = new byte[width * height * 4];
        MemoryMarshal.Cast<byte, uint>(pixels.AsSpan()).Fill(argb);
        return pixels;
    }

    private static void MeasureFrames(WatchFrames frames, PaintProbe paint, int width, int height, byte[] red, byte[] blue)
    {
        const int warmup = 4, count = 64;
        var samples = new double[count];
        var random = new Random(20261221);
        for (int i = 0; i < warmup + count; i++)
        {
            // Qabul vaqtini UI taymeri fazasiga bog‘lamaymiz. Kadrlar oldindan tayyor.
            Thread.Sleep(random.Next(5, 88));
            bool isRed = i % 2 == 0;
            var next = paint.Expect(isRed ? Color.Red : Color.Blue);
            long start = Stopwatch.GetTimestamp();
            frames.Present(width, height, isRed ? red : blue);
            long end = next.WaitAsync(TimeSpan.FromSeconds(3)).GetAwaiter().GetResult();
            if (i >= warmup) samples[i - warmup] = Stopwatch.GetElapsedTime(start, end).TotalMilliseconds;
        }
        Console.WriteLine(FormattableString.Invariant($"{width}x{height} samples_ms={string.Join(",", samples.Select(ms => ms.ToString("F3", System.Globalization.CultureInfo.InvariantCulture)))}"));
        Array.Sort(samples);
        Console.WriteLine(FormattableString.Invariant($"{width}x{height} n={count} p50_ms={samples[(count - 1) / 2]:F3} p95_ms={samples[(int)Math.Ceiling(count * .95) - 1]:F3}"));
    }

    // Oddiy WM_PAINT qaytgach, faqat o‘z sirtimiz markazidagi bitta pikselni o‘qiymiz.
    private sealed class PaintProbe : NativeWindow, IDisposable
    {
        private sealed record Sample(uint Color, bool FirstOnly, TaskCompletionSource<long> Done);
        private Sample? pending;
        private readonly Point center;

        internal PaintProbe(VideoSurface surface)
        {
            center = new Point(surface.ClientSize.Width / 2, surface.ClientSize.Height / 2);
            AssignHandle(surface.Handle);
        }

        internal Task<long> Expect(Color color, bool firstOnly = false)
        {
            var sample = new Sample((uint)ColorTranslator.ToWin32(color), firstOnly,
                new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously));
            if (Interlocked.CompareExchange(ref pending, sample, null) != null)
                throw new InvalidOperationException("Oldingi kadr hali o‘lchanmagan.");
            return sample.Done.Task;
        }

        protected override void WndProc(ref Message m)
        {
            const int wmPaint = 0x000F;
            base.WndProc(ref m);
            if (m.Msg != wmPaint || Volatile.Read(ref pending) is not { } sample) return;
            IntPtr dc = GetDC(Handle);
            uint pixel;
            long end;
            try
            {
                pixel = GetPixel(dc, center.X, center.Y);
                end = Stopwatch.GetTimestamp();
            }
            finally { if (dc != IntPtr.Zero) ReleaseDC(Handle, dc); }
            if (pixel != sample.Color && !sample.FirstOnly && pixel != uint.MaxValue) return;
            Interlocked.Exchange(ref pending, null);
            if (pixel == sample.Color) sample.Done.SetResult(end);
            else sample.Done.SetException(new InvalidOperationException("Bo‘yalgan sirt pikseli kutilgan rangga mos emas."));
        }

        public void Dispose() => ReleaseHandle();
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr window);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("gdi32.dll")] private static extern uint GetPixel(IntPtr dc, int x, int y);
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
