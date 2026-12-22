using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--capture`: xizmat `captureThumbnail` so'raydi, UI javob beradi (fake quvur serveri). Qism 1 - quvur mantiqi (soxta olish),
// qism 2 - haqiqiy GDI olish (Xvfb/Wine yoki Windows): o'lcham, JPEG, rang, secure desktop.
internal static class CaptureChecks
{
    internal static int Run()
    {
        var service = new FakeService();
        var fake = new FakeCapture();
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false, capture: fake.Capture);
        return CheckKit.Run(app, async () =>
        {
            try
            {
                await Pipe(service, fake);
                await Real(service, fake);
            }
            finally { await service.DisposeAsync(); }
        });
    }

    private sealed class FakeCapture
    {
        public int Calls;
        public int LastWidth;
        public int ThreadId;
        public Func<byte[]?> Result = () => null;
        // Berilsa soxta natija o'rniga shu (haqiqiy `ScreenCapture`).
        public Func<int, byte[]?>? Override;
        public ManualResetEventSlim? Gate;

        public byte[]? Capture(int maxWidth)
        {
            Interlocked.Increment(ref Calls);
            LastWidth = maxWidth;
            ThreadId = Environment.CurrentManagedThreadId;
            Gate?.Wait();
            return Override is { } real ? real(maxWidth) : Result();
        }
    }

    private static readonly byte[] Jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4];

    private static async Task Pipe(FakeService service, FakeCapture fake)
    {
        await service.NextAsync<HelloMessage>("UI hello yubordi");
        var uiThread = Environment.CurrentManagedThreadId;

        fake.Result = () => Jpeg;
        await service.SendAsync(new CaptureThumbnailMessage { Id = 1, MaxWidth = 320 });
        var (sent, bytes) = await service.NextFrameAsync<ThumbnailMessage>("UI kadr yubordi");
        CheckKit.Require(sent.Id == 1 && bytes.SequenceEqual(Jpeg) && sent.Bytes == Jpeg.Length, "captureThumbnail: UI thumbnail{id} va JPEG baytlarini qaytardi");
        CheckKit.Equal(fake.LastWidth, 320, "olish xizmat bergan maxWidth bilan");
        CheckKit.Require(fake.ThreadId != uiThread, "olish UI oqimida emas (oyna chizilishini to'xtatmaydi)");

        var next = 10;
        foreach (var (name, result) in new (string, Func<byte[]?>)[]
                 {
                     ("olish null (secure desktop, xato)", () => null),
                     ("olish istisno berdi", () => throw new InvalidOperationException("GDI xatosi")),
                     ("bo'sh kadr", () => []),
                     ("262145 baytli kadr (quvur yozmaydi, ulanishni uzmaydi)", () => new byte[ThumbnailLimits.MaxBytes + 1]),
                 })
        {
            fake.Result = result;
            var id = next++;
            await service.SendAsync(new CaptureThumbnailMessage { Id = id, MaxWidth = 480 });
            var none = await service.NextAsync<ThumbnailNoneMessage>($"{name}: thumbnailNone");
            CheckKit.Equal(none.Id, (long)id, $"{name}: thumbnailNone o'sha id bilan");
        }
        CheckKit.Equal(service.Connections, 1, "rad etilgan kadrlar ulanishni uzmadi");
        fake.Result = () => new byte[ThumbnailLimits.MaxBytes];
        await service.SendAsync(new CaptureThumbnailMessage { Id = 20, MaxWidth = 480 });
        var (atLimit, big) = await service.NextFrameAsync<ThumbnailMessage>("aynan 262144 baytli kadr yuboriladi");
        CheckKit.Require(atLimit.Id == 20 && big.Length == ThumbnailLimits.MaxBytes, "aynan 262144 baytli kadr o'tadi");

        // Band: olish tugamaguncha yangi so'rov kutmaydi, darhol thumbnailNone; olish tugagach birinchisi javob oladi.
        fake.Result = () => Jpeg;
        fake.Gate = new ManualResetEventSlim(false);
        var baseline = fake.Calls;
        await service.SendAsync(new CaptureThumbnailMessage { Id = 30, MaxWidth = 320 });
        await CheckKit.Until(() => fake.Calls > baseline, "birinchi so'rov olishni boshladi");
        await service.SendAsync(new CaptureThumbnailMessage { Id = 31, MaxWidth = 320 });
        CheckKit.Equal((await service.NextAsync<ThumbnailNoneMessage>("band UI: thumbnailNone")).Id, 31L, "olish band: ikkinchi so'rovga darhol thumbnailNone");
        fake.Gate.Set();
        CheckKit.Equal((await service.NextAsync<ThumbnailMessage>("band tugadi: kadr")).Id, 30L, "olish tugagach birinchi so'rov kadr oladi");
        fake.Gate = null;
    }

    private static async Task Real(FakeService service, FakeCapture fake)
    {
        // Haqiqiy tekshiruv (almashtirilmagan): oddiy ish stolida `OpenInputDesktop` + nom `Default` bo'lishi shart, aks holda ishlab
        // chiqarishda miniatura umuman chiqmaydi.
        CheckKit.Require(ScreenCapture.InputDesktopIsDefault(), "kirish ish stoli Default (OpenInputDesktop va GetUserObjectInformation ishlaydi)");
        var screen = SystemInformation.PrimaryMonitorSize;
        Console.WriteLine($"INFO displey {screen.Width}x{screen.Height}");
        using var wall = new Form
        {
            FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(Point.Empty, screen),
            TopMost = true, ShowInTaskbar = false, BackColor = Color.FromArgb(200, 40, 40),
        };
        wall.Show();
        await Task.Delay(700);

        var saved = ScreenCapture.InputDesktopIsDefault;
        try
        {
            var frame = await Task.Run(() => ScreenCapture.Jpeg(320)) ?? throw new InvalidOperationException("YIQILDI: haqiqiy olish kadr bermadi");
            CheckKit.Require(frame is [0xFF, 0xD8, 0xFF, ..] && frame.Length is > 100 and <= ThumbnailLimits.MaxBytes, $"haqiqiy olish: JPEG, hajmi chegarada ({frame.Length} bayt)");
            using var image = new Bitmap(new MemoryStream(frame));
            var expectedWidth = Math.Min(320, screen.Width);
            CheckKit.Equal(image.Width, expectedWidth, "kenglik = min(maxWidth, displey eni)");
            CheckKit.Equal(image.Height, (int)Math.Round(screen.Height * (expectedWidth / (double)screen.Width)), "balandlik nisbat bo'yicha");
            var px = image.GetPixel(image.Width / 2, image.Height / 2);
            CheckKit.Require(Math.Abs(px.R - 200) <= 24 && Math.Abs(px.G - 40) <= 24 && Math.Abs(px.B - 40) <= 24, $"markaz pikseli oyna rangida (R{px.R} G{px.G} B{px.B})");
            var corner = image.GetPixel(2, 2);
            CheckKit.Require(Math.Abs(corner.R - 200) <= 24 && Math.Abs(corner.G - 40) <= 24, "burchak pikseli ham (butun displey olindi)");

            var wide = await Task.Run(() => ScreenCapture.Jpeg(10_000)) ?? throw new InvalidOperationException("YIQILDI: 10000 so'rovi kadr bermadi");
            using var wideImage = new Bitmap(new MemoryStream(wide));
            CheckKit.Equal(wideImage.Width, Math.Min(ThumbnailLimits.MaxWidth, screen.Width), "maxWidth 480 bilan chegaralanadi");
            using var tiny = new Bitmap(new MemoryStream((await Task.Run(() => ScreenCapture.Jpeg(1)))!));
            CheckKit.Require(tiny.Width >= 1 && tiny.Height >= 1, "juda kichik maxWidth ham kamida 1x1");

            // Secure desktop yoki qulflangan ish stoli: bo'sh kadr yuborilmaydi.
            ScreenCapture.InputDesktopIsDefault = () => false;
            CheckKit.Require(await Task.Run(() => ScreenCapture.Jpeg(320)) == null, "kirish ish stoli Default emas (UAC secure desktop): kadr yo'q");

            // Quvur yo'li: xizmat so'rovi -> ServiceLink -> ScreenCapture -> quvur (haqiqiy JPEG baytlari).
            ScreenCapture.InputDesktopIsDefault = () => true;
            fake.Override = ScreenCapture.Jpeg;
            await service.SendAsync(new CaptureThumbnailMessage { Id = 99, MaxWidth = 320 });
            var (sent, bytes) = await service.NextFrameAsync<ThumbnailMessage>("quvur yo'li: kadr");
            using var viaPipe = new Bitmap(new MemoryStream(bytes));
            CheckKit.Require(sent.Id == 99 && bytes is [0xFF, 0xD8, 0xFF, ..] && viaPipe.Width == expectedWidth, "quvur yo'li: haqiqiy JPEG UI dan xizmatga keldi");
            ScreenCapture.InputDesktopIsDefault = () => false;
            await service.SendAsync(new CaptureThumbnailMessage { Id = 100, MaxWidth = 320 });
            CheckKit.Equal((await service.NextAsync<ThumbnailNoneMessage>("secure desktop: thumbnailNone")).Id, 100L, "secure desktop: quvurga bo'sh kadr emas, thumbnailNone ketdi");
        }
        finally { ScreenCapture.InputDesktopIsDefault = saved; wall.Close(); }
    }
}
