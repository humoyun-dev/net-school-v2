using System.Diagnostics;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--message`: xabar oynasi va bildirishnoma, fake quvur serveri bilan (xizmat o'rnida). Tasdiq tartibi: birinchi Paint, ikki
// compositor yangilanishi, ko'rinib turgani, so'ng `rendered`. 64 namunaning p50/p95 qiymati D02 ning lokal o'lchovi.
internal static class MessageChecks
{
    internal static int Run()
    {
        var service = new FakeService();
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false);
        return CheckKit.Run(app, async () =>
        {
            try { await Scenario(service, app); }
            finally { await service.DisposeAsync(); }
        });
    }

    private static List<MessageWindow> Windows() => Application.OpenForms.OfType<MessageWindow>().ToList();

    private static async Task Scenario(FakeService service, StudentApp app)
    {
        await service.NextAsync<HelloMessage>("UI birinchi bo'lib hello yubordi");

        // Matn faqat Label.Text: belgilar ("&", "<b>") tahrirlanmaydi, mnemonika yoqilmagan.
        var text = "Dars 2-xonada & <b>boshlandi</b> %s {0}\nIkkinchi qator: ўзбекча, русский, English";
        var id = Guid.NewGuid();
        var sent = Stopwatch.GetTimestamp();
        await service.SendAsync(new ShowMessage { CommandId = id, Text = text, TtlMs = 20_000 });
        var rendered = await service.NextAsync<RenderedMessage>("xabar chizildi");
        CheckKit.Require(rendered.CommandId == id && rendered.Ok, $"rendered{{ok:true}} xabar id si bilan keldi ({Stopwatch.GetElapsedTime(sent).TotalMilliseconds:F0} ms)");
        var window = Windows().Single();
        CheckKit.Equal(window.Body.Text, text, "matn Label.Text ga aynan shu holda berilgan");
        CheckKit.Require(!window.Body.UseMnemonic && window.TopMost && window.Visible && !window.ShowInTaskbar, "yorliq mnemonikasiz, oyna eng ustki va ko'rinadi");
        CheckKit.Require(RenderConfirm.IsShown(window), "oyna ko'rinib turibdi");
        var pixels = TextPixels(window);
        CheckKit.Require(pixels >= 100, $"oyna markazidagi matn yorlig'ida matn piksellari bor ({pixels} ta)");
        window.Close();
        await CheckKit.Until(() => Windows().Count == 0, "oyna yopildi");

        // TTL tugagan: tasdiq kelmaydi.
        await service.SendAsync(new ShowMessage { CommandId = id = Guid.NewGuid(), Text = "eski", TtlMs = 0 });
        rendered = await service.NextAsync<RenderedMessage>("TTL tugagan xabar");
        CheckKit.Require(rendered.CommandId == id && !rendered.Ok, "TTL tugagan xabar uchun rendered{ok:false}");
        await CheckKit.Until(() => Windows().Count == 0, "tasdiqlanmagan oyna yopildi");

        // Oyna tasdiqdan oldin yopilsa.
        await WithFlush(async _ =>
        {
            foreach (var open in Windows()) open.Close();
            await Task.Delay(30);
        }, async () =>
        {
            await service.SendAsync(new ShowMessage { CommandId = id = Guid.NewGuid(), Text = "yopiladi", TtlMs = 20_000 });
            rendered = await service.NextAsync<RenderedMessage>("yopilgan oyna");
        });
        CheckKit.Require(rendered.CommandId == id && !rendered.Ok, "TTL dan oldin yopilgan oyna uchun rendered{ok:false}");

        // Oyna tasdiqdan oldin kichraytirilsa.
        await WithFlush(async _ =>
        {
            foreach (var open in Windows()) open.WindowState = FormWindowState.Minimized;
            await Task.Delay(30);
        }, async () =>
        {
            await service.SendAsync(new ShowMessage { CommandId = id = Guid.NewGuid(), Text = "kichrayadi", TtlMs = 20_000 });
            rendered = await service.NextAsync<RenderedMessage>("kichraytirilgan oyna");
        });
        CheckKit.Require(rendered.CommandId == id && !rendered.Ok, "kichraytirilgan oyna uchun rendered{ok:false}");
        await CheckKit.Until(() => Windows().Count == 0, "kichraytirilgan oyna yopildi");

        // Compositor kutishi TTL dan uzoq cho'zilsa (0,7 s) tasdiq muddati tugaydi.
        await WithFlush(ct => Task.Delay(TimeSpan.FromSeconds(30), ct), async () =>
        {
            var started = Stopwatch.GetTimestamp();
            await service.SendAsync(new ShowMessage { CommandId = id = Guid.NewGuid(), Text = "chizilmaydi", TtlMs = 700 });
            rendered = await service.NextAsync<RenderedMessage>("TTL tugagan oyna");
            CheckKit.Require(rendered.CommandId == id && !rendered.Ok && Stopwatch.GetElapsedTime(started).TotalSeconds < 5, "tasdiq TTL (0,7 s) tugagach rendered{ok:false}");
        });
        await CheckKit.Until(() => Windows().Count == 0, "TTL tugagan oyna yopildi");

        // Har xabar alohida oyna.
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        await service.SendAsync(new ShowMessage { CommandId = first, Text = "birinchi", TtlMs = 20_000 });
        await service.SendAsync(new ShowMessage { CommandId = second, Text = "ikkinchi", TtlMs = 20_000 });
        var results = new[] { await service.NextAsync<RenderedMessage>("birinchi"), await service.NextAsync<RenderedMessage>("ikkinchi") };
        CheckKit.Require(results.All(r => r.Ok) && results.Select(r => r.CommandId).Order().SequenceEqual(new[] { first, second }.Order()), "ikki xabar ikki tasdiq oldi");
        CheckKit.Equal(Windows().Count, 2, "har xabar alohida oynada");
        foreach (var open in Windows()) open.Close();

        // Chizilish vaqti: 64 namuna (4 isitish).
        const int warmup = 4, count = 64;
        var samples = new double[count];
        for (var i = 0; i < warmup + count; i++)
        {
            id = Guid.NewGuid();
            var start = Stopwatch.GetTimestamp();
            await service.SendAsync(new ShowMessage { CommandId = id, Text = $"Namuna {i}: o'qituvchidan xabar", TtlMs = 20_000 });
            rendered = await service.NextAsync<RenderedMessage>($"{i}-namuna");
            var elapsed = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
            if (!rendered.Ok || rendered.CommandId != id) throw new InvalidOperationException($"YIQILDI: {i}-namuna tasdiqlanmadi");
            if (i >= warmup) samples[i - warmup] = elapsed;
            foreach (var open in Windows()) open.Close();
            await CheckKit.Until(() => Windows().Count == 0, "namuna oynasi yopildi");
        }
        var (p50, p95) = CheckKit.Percentiles(samples);
        Console.WriteLine(FormattableString.Invariant($"xabar n={count} p50_ms={p50:F1} p95_ms={p95:F1} (rendered{{ok:true}} gacha, fake quvur)"));
        CheckKit.Ok("xabar chizilish vaqti 64 namunada o'lchandi");

        // Bildirishnoma: fayl nomi tozalanadi, fokus olinmaydi.
        await service.SendAsync(new NoticeMessage { Kind = NoticeKind.FileReceived, Name = "hisobot‮gpj.exe\u0007.docx" });
        await CheckKit.Until(() => Application.OpenForms.OfType<NoticeWindow>().Any(), "bildirishnoma oynasi ochildi");
        var notice = Application.OpenForms.OfType<NoticeWindow>().Single();
        CheckKit.Equal(notice.Body.Text, Strings.Uzbek.Format("fileReceived", "hisobotgpj.exe.docx"), "fayl nomi boshqaruv va yo'nalish belgilarisiz");
        CheckKit.Require(notice.TopMost && !notice.ShowInTaskbar && !notice.Body.UseMnemonic, "bildirishnoma eng ustki, vazifalar panelida emas");
        CheckKit.Equal(NoticeWindow.DisplayName(new string('a', 500)).Length, 121, "uzun nom 120 belgigacha qisqartiriladi");
        CheckKit.Equal(NoticeWindow.DisplayName(null), "", "nom yo'q bo'lsa bo'sh");
        await service.SendAsync(new NoticeMessage { Kind = NoticeKind.DiskFull });
        await CheckKit.Until(() => Application.OpenForms.OfType<NoticeWindow>().Count() == 2, "diskda joy yo'q bildirishnomasi");
        CheckKit.Require(Application.OpenForms.OfType<NoticeWindow>().Any(n => n.Body.Text == Strings.Uzbek["fileDiskFull"]), "diskda joy yo'q matni");
        foreach (var n in Application.OpenForms.OfType<NoticeWindow>().ToList()) n.Close();

        // Xizmat protokolni buzsa (UI turi yuboradi) UI ulanishni uzadi va qayta ulanadi.
        var before = service.Connections;
        await service.SendAsync(new HelloMessage { Version = "soxta" });
        await CheckKit.Until(() => service.Connections > before, "protokol buzilganda UI qayta ulanadi");
        await service.NextAsync<HelloMessage>("qayta ulanishda hello");

        // Ulanish uzilsa, kutilayotgan xabar uchun javob yuborilmaydi va oyna qolmaydi; qayta ulangach yangi xabar ishlaydi.
        service.Drop();
        await CheckKit.Until(() => service.Connections > before + 1, "ulanish uzilgach UI qayta ulandi");
        await service.NextAsync<HelloMessage>("uzilishdan keyingi hello");
        await service.SendAsync(new ShowMessage { CommandId = id = Guid.NewGuid(), Text = "qayta ulangandan keyin", TtlMs = 20_000 });
        rendered = await service.NextAsync<RenderedMessage>("qayta ulangandan keyingi xabar");
        CheckKit.Require(rendered.Ok && rendered.CommandId == id, "qayta ulangandan keyin xabar chiziladi");
        foreach (var open in Windows()) open.Close();
    }

    private static async Task WithFlush(Func<CancellationToken, Task>? flush, Func<Task> body)
    {
        var original = RenderConfirm.Flush;
        if (flush != null) RenderConfirm.Flush = flush;
        try { await body(); }
        finally { RenderConfirm.Flush = original; }
    }

    // Yorliq ekranidagi (haqiqiy ekran yoki, u bo'lmasa, oynaning o'zi chizgan) fon rangidan farqli piksellar.
    private static int TextPixels(MessageWindow window)
    {
        var area = window.Body.RectangleToScreen(window.Body.ClientRectangle);
        using var screen = new Bitmap(area.Width, area.Height);
        using (var g = Graphics.FromImage(screen)) g.CopyFromScreen(area.Location, Point.Empty, area.Size);
        var count = Count(screen);
        if (count > 0) return count;
        using var printed = new Bitmap(area.Width, area.Height);
        window.Body.DrawToBitmap(printed, new Rectangle(Point.Empty, area.Size));
        Console.WriteLine("ESLATMA: ekran nusxasi bo'sh qaytdi, oynaning o'zi chizgan bitmap tekshirildi");
        return Count(printed);
    }

    private static int Count(Bitmap bitmap)
    {
        var back = Theme.Back;
        var count = 0;
        for (var y = 0; y < bitmap.Height; y += 1)
            for (var x = 0; x < bitmap.Width; x += 1)
            {
                var c = bitmap.GetPixel(x, y);
                if (Math.Abs(c.R - back.R) + Math.Abs(c.G - back.G) + Math.Abs(c.B - back.B) > 150) count++;
            }
        return count;
    }
}
