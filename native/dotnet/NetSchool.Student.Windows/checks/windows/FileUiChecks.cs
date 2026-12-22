using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--files`: dars faylini o'quvchi papkasiga saqlash va «Topshiriq yuborish» tugmasi, soxta quvur serveri bilan.
internal static class FileUiChecks
{
    private static readonly Guid LessonA = Guid.Parse("951703e5-9b47-454c-b41f-01a5a1d0551b");
    private static readonly Guid LessonB = Guid.Parse("7a1f2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b");

    private static AgentStatus Status(Guid? lesson) => new(HubState.Online, null, lesson,
        new OverlayView(false, null, null), 0, Enforcement.Soft, null, "off", "off");

    internal static int Run()
    {
        var root = Directory.CreateTempSubdirectory("ns-ui-files-").FullName;
        var service = new FakeService();
        var folder = Path.Combine(root, "Documents", "NetSchool");
        var app = new StudentApp(service.Connector, Strings.Uzbek, registerHotkey: false, documents: () => folder);
        var result = CheckKit.Run(app, async () =>
        {
            try { await Scenario(service, app, root, folder); }
            finally { await service.DisposeAsync(); }
        });
        try { Directory.Delete(root, true); }
        catch (IOException) { }
        return result;
    }

    private static async Task Scenario(FakeService service, StudentApp app, string root, string folder)
    {
        var s = Strings.Uzbek;
        var window = app.Status;
        await service.NextAsync<HelloMessage>("hello");

        CheckKit.Require(FileSaver.Documents().EndsWith(Path.DirectorySeparatorChar + "NetSchool", StringComparison.Ordinal) && Path.IsPathFullyQualified(FileSaver.Documents()),
            $"standart joy to'liq yo'l: {FileSaver.Documents()}");

        // Dars fayli: bo'laklar, nom xavfsiz, mavjudi ustiga yozilmaydi.
        var body = RandomNumberGenerator.GetBytes(SubmissionQueue.ChunkBytes + 1000);
        var sha = Convert.ToHexStringLower(SHA256.HashData(body));
        long id = 0;
        async Task<SaveReplyMessage> Offer(string name, byte[] content, string hash)
        {
            var current = ++id;
            await service.SendAsync(new SaveMessage { Id = current, Name = name, Size = content.Length, Sha256 = hash });
            var reply = await service.NextAsync<SaveReplyMessage>("saveReply");
            for (var at = 0; reply.State == SaveState.Next && at < content.Length; at += SubmissionQueue.ChunkBytes)
            {
                await service.SendAsync(new SaveDataMessage { Id = current }, content[at..Math.Min(content.Length, at + SubmissionQueue.ChunkBytes)]);
                reply = await service.NextAsync<SaveReplyMessage>("saveReply (bo'lak)");
            }
            return reply;
        }
        var saved = await Offer("Vazifa.zip", body, sha);
        CheckKit.Require(saved is { State: SaveState.Saved, Name: "Vazifa.zip" } && File.ReadAllBytes(Path.Combine(folder, "Vazifa.zip")).SequenceEqual(body), "dars fayli saqlandi");
        saved = await Offer("Vazifa.zip", body, sha);
        CheckKit.Require(saved is { State: SaveState.Saved, Name: "Vazifa.zip" } && Directory.GetFileSystemEntries(folder).Length == 1, "qayta yetkazish: ikkinchi nusxa yo'q");
        File.WriteAllText(Path.Combine(folder, "Vazifa.zip"), "o'quvchi tahrirlagan");
        saved = await Offer("Vazifa.zip", body, sha);
        CheckKit.Require(saved.Name == "Vazifa (2).zip" && File.ReadAllText(Path.Combine(folder, "Vazifa.zip")) == "o'quvchi tahrirlagan", "mavjud fayl ustiga yozilmaydi");
        byte[] small = [1, 2, 3];
        var smallSha = Convert.ToHexStringLower(SHA256.HashData(small));
        foreach (var (input, expected) in new[] { ("CON.txt", "_CON.txt"), ("report. . .", "report"), ("..\\..\\evil.exe", ".._.._evil.exe"), ("a:b.txt", "a_b.txt") })
            CheckKit.Equal((await Offer(input, small, smallSha)).Name, expected, $"Windows'da xavfsiz nom: {input}");
        CheckKit.Require(Directory.GetFileSystemEntries(root).Length == 1, "papkadan tashqariga yozilmadi");
        var before = Directory.GetFileSystemEntries(folder).Length;
        CheckKit.Equal((await Offer("yomon.bin", small, new string('0', 64))).State, SaveState.Failed, "nazorat yig'indisi mos emas: saqlanmaydi");
        CheckKit.Equal(Directory.GetFileSystemEntries(folder).Length, before, "yaroqsiz fayldan qoldiq yo'q");

        // Saqlash o'rtasida uzilish: vaqtinchalik fayl o'chadi.
        await service.SendAsync(new SaveMessage { Id = ++id, Name = "yarim.bin", Size = body.Length, Sha256 = sha });
        CheckKit.Equal((await service.NextAsync<SaveReplyMessage>("yarim")).State, SaveState.Next, "yarim saqlash boshlandi");
        service.Drop();
        await CheckKit.Until(() => Directory.GetFileSystemEntries(folder).Length == before, "uzilganda vaqtinchalik fayl o'chirildi");
        await service.NextAsync<HelloMessage>("qayta ulanish");

        // Topshiriq tugmasi: faqat dars bor paytda, yordam tugmasidan keyin.
        await service.SendAsync(new StatusMessage { Status = Status(null) });
        await CheckKit.Until(() => window.Texts.Contains(s["lessonNone"]), "dars yo'q");
        CheckKit.Require(window.SubmitButton == null, "dars yo'q: topshiriq tugmasi yo'q");
        await service.SendAsync(new StatusMessage { Status = Status(LessonA) });
        await CheckKit.Until(() => window.SubmitButton is { Enabled: true }, "dars bor: «Topshiriq yuborish» tugmasi");
        CheckKit.Require(window.ActionButton?.Text == s["helpRaise"] && s["fileSend"] == "Topshiriq yuborish", "yordam tugmasi birinchi bo'lib qoladi");
        window.Show();

        // Haqiqiy `OpenFileDialog`: ochiladi, bekor qilinganda hech narsa yuborilmaydi.
        var closer = new Thread(CloseDialog) { IsBackground = true };
        closer.Start();
        service.Drain();
        window.SubmitButton!.PerformClick();
        closer.Join(TimeSpan.FromSeconds(15));
        await CheckKit.Until(() => window.SubmitButton is { Enabled: true }, "dialog bekor qilindi: tugma yana faol", 20);
        CheckKit.Require(dialogSeen && !service.HasQueued, "tizim fayl dialogi ochildi, bekor qilinganda hech narsa yuborilmadi");

        // Tanlash paytida dars almashsa ham topshiriq tugma bosilgan darsga ketadi; dars har bo'lakda shu.
        var work = Path.Combine(root, "Mening ishim.bin");
        File.WriteAllBytes(work, body);
        window.PickFile = _ =>
        {
            window.Apply(Status(LessonB));
            return work;
        };
        service.Drain();
        window.SubmitButton!.PerformClick();
        var (first, firstBytes) = await service.NextFrameAsync<SubmitMessage>("birinchi bo'lak");
        CheckKit.Require(first.LessonId == LessonA && first.Name == "Mening ishim.bin" && first.Size == body.Length && first.Offset == 0 && firstBytes.Length == SubmissionQueue.ChunkBytes,
            "topshiriq bo'lagi: bosilgan paytdagi dars, fayl nomi (yo'lsiz), 1 MiB");
        CheckKit.Require(window.SubmitButton is { Enabled: false }, "yuborilayotganda tugma o'chiq");
        await service.SendAsync(new SubmitReplyMessage { Id = first.Id, Ok = true });
        var (second, secondBytes) = await service.NextFrameAsync<SubmitMessage>("ikkinchi bo'lak");
        CheckKit.Require(second.LessonId == LessonA && second.Offset == SubmissionQueue.ChunkBytes && firstBytes.Concat(secondBytes).SequenceEqual(body), "qolgan baytlar aynan, dars o'sha");
        await service.SendAsync(new SubmitReplyMessage { Id = second.Id, Ok = true });
        await CheckKit.Until(() => window.Texts.Contains(s["fileQueued"]) && window.SubmitButton is { Enabled: true }, "navbatga qo'yildi matni, tugma yana faol");

        window.PickFile = _ => work;
        window.SubmitButton!.PerformClick();
        var (refused, _) = await service.NextFrameAsync<SubmitMessage>("rad etiladigan bo'lak");
        await service.SendAsync(new SubmitReplyMessage { Id = refused.Id, Ok = false });
        var refusedLine = $"{s["fileSubmitFailed"]} (Mening ishim.bin)";
        await CheckKit.Until(() => window.Texts.Contains(refusedLine), "xizmat rad etdi: 'Ishni topshirib bo'lmadi' fayl nomi bilan");

        // Rad javobining bildirishnomasi (`id` yo'q): faqat oyna, tasdiqlanmaydi.
        service.Drain();
        await service.SendAsync(new NoticeMessage { Kind = NoticeKind.SubmitFailed, Name = "Mening ishim.bin" });
        await CheckKit.Until(() => Application.OpenForms.OfType<NoticeWindow>().Any(n => n.Body.Text == refusedLine), "rad bildirishnomasi fayl nomi bilan");
        await Task.Delay(300);
        CheckKit.Require(!service.HasQueued && window.Texts.Count(t => t == refusedLine) == 1, "`id` siz bildirishnoma tasdiqlanmaydi va qator takrorlanmaydi");

        // Xizmatdan natija: fayl nomi bilan, holat oynasida qoladi va ko'rsatilgach `rendered` bilan tasdiqlanadi.
        const string ended = "Topshiriq yuborilmadi: dars tugagan (Mening ishim.bin)";
        var lost = Guid.NewGuid();
        await service.SendAsync(new NoticeMessage { Kind = NoticeKind.SubmitLessonEnded, Name = "Mening ishim.bin", Id = lost });
        var ack = await service.NextAsync<RenderedMessage>("natija tasdig'i");
        CheckKit.Require(ack.CommandId == lost && ack.Ok && window.Texts.Contains(ended) && Application.OpenForms.OfType<NoticeWindow>().Any(n => n.Body.Text == ended),
            "«Topshiriq yuborilmadi: dars tugagan» nomi bilan holat oynasida va bildirishnomada, tasdiq yuborildi");

        // Keyingi muvaffaqiyatlar xato qatorlarini almashtirmaydi va siqib chiqarmaydi.
        for (var i = 0; i < 8; i++)
        {
            await service.SendAsync(new NoticeMessage { Kind = NoticeKind.Submitted, Name = $"ish{i}.bin", Id = Guid.NewGuid() });
            await service.NextAsync<RenderedMessage>($"muvaffaqiyat tasdig'i {i}");
        }
        CheckKit.Require(window.Texts.Contains($"{s["fileSubmitted"]} (ish7.bin)") && window.Texts.Contains(ended) && window.Texts.Contains(refusedLine),
            "muvaffaqiyat xatoni yashirmaydi; qatorlar cheklanganda avval muvaffaqiyatlar chiqariladi");
    }

    private static volatile bool dialogSeen;

    // Modal dialog UI ipini band qiladi: alohida ip uni topib yopadi.
    private static void CloseDialog()
    {
        var clock = Stopwatch.StartNew();
        while (clock.Elapsed < TimeSpan.FromSeconds(12))
        {
            Thread.Sleep(200);
            var found = false;
            EnumWindows((window, _) =>
            {
                GetWindowThreadProcessId(window, out var owner);
                var name = new char[16];
                var length = GetClassNameW(window, name, name.Length);
                if (owner != Environment.ProcessId || !IsWindowVisible(window) || new string(name, 0, length) != "#32770") return true;
                found = dialogSeen = true;
                PostMessageW(window, 0x0010 /* WM_CLOSE */, 0, 0);
                return false;
            }, 0);
            if (found) return;
        }
    }

    private delegate bool EnumProc(nint window, nint state);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool EnumWindows(EnumProc proc, nint state);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetWindowThreadProcessId(nint window, out int process);

    [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(nint window, [Out] char[] name, int length);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool IsWindowVisible(nint window);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool PostMessageW(nint window, uint message, nint wParam, nint lParam);
}
