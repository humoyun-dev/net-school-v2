using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using NetSchool.Device;

// Task 11 (D06): dars fayli qabul qilish (`files.test.ts` holatlari, `safeName` vektorlari) va topshiriqlar navbati.
internal static class FileChecks
{
    private static readonly Guid Lesson = Checks.Lesson;

    public static async Task RunAsync()
    {
        Names();
        Saving();
        await Receiving();
        await ReceivingThroughCommands();
        Accepting();
        await Uploading();
        await Restarting();
        await Outcomes();
        await FinishedIsNotDeclaredAgain();
        await WithAgent();
    }

    // Topshiruvchi foydalanuvchi (quvur sessiyasining SID i) va begona.
    private const string Owner = "S-1-5-21-1", Stranger = "S-1-5-21-2";

    private static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static string Temp() => Directory.CreateTempSubdirectory("ns-files-").FullName;

    private static string[] Listing(string dir) =>
        Directory.EnumerateFileSystemEntries(dir).Select(p => Path.GetFileName(p)).Order(StringComparer.Ordinal).ToArray();

    private static void Names()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/companion-vectors.json")));
        var count = 0;
        foreach (var v in doc.RootElement.GetProperty("safeName").EnumerateArray())
        {
            var input = v.GetProperty("input").GetString()!;
            Check.Eq(LessonFileNames.SafeName(input), v.GetProperty("output").GetString()!, $"safeName vektori: {(input.Length > 40 ? input[..40] + "..." : input)}");
            count++;
        }
        Check.True(count >= 15, "safeName vektorlari to'liq");
        foreach (var (input, expected) in new[]
        {
            ("CON .txt", "_CON .txt"), ("COM\u00b9.log", "_COM\u00b9.log"), ("conout$", "_conout$"), ("console.txt", "console.txt"),
            ("invoice\u202Egnp.exe", "invoice_gnp.exe"), ("a\ud800b", "a_b"), (".bashrc", ".bashrc"), ("a..b", "a..b"),
        })
            Check.Eq(LessonFileNames.SafeName(input), expected, $"safeName qo'shimcha: {expected}");
        var cut = LessonFileNames.SafeName(new string('a', 145) + "\ud83d\ude00\ud83d\ude00\ud83d\ude00.txt");
        Check.True(cut.Length <= 150 && cut.EndsWith(".txt") && !cut.Where((c, i) => char.IsHighSurrogate(c) && (i + 1 >= cut.Length || !char.IsLowSurrogate(cut[i + 1]))).Any(),
            "qisqartirish surrogat juftligini bo'lmaydi");
        Check.True(!LessonFileNames.SafeName(new string('a', 149) + " bbbb").EndsWith(' '), "qisqartirishdan keyin oxirida bo'sh joy qolmaydi");
        Check.Eq(LessonFileNames.Numbered("Vazifa.zip", 2), "Vazifa (2).zip", "nom raqami kengaytmadan oldin");
        Check.Eq(LessonFileNames.Numbered(".bashrc", 2), ".bashrc (2)", "nuqta bilan boshlangan nom kengaytma emas (Node extname)");
    }

    private static string Save(string folder, string name, byte[] body, int chunk = 7)
    {
        using var save = FolderSave.Open(folder, name, body.Length, Sha(body));
        if (save.Existing is { } existing) return existing;
        for (var at = 0; at < body.Length; at += chunk) save.Write(body.AsSpan(at, Math.Min(chunk, body.Length - at)));
        return save.Commit();
    }

    private static void Saving()
    {
        var root = Temp();
        var folder = Path.Combine(root, "NetSchool");
        var body = RandomNumberGenerator.GetBytes(1000);
        Check.Eq(Save(folder, "Vazifa.zip", body), "Vazifa.zip", "fayl saqlandi (papka yaratildi)");
        Check.True(File.ReadAllBytes(Path.Combine(folder, "Vazifa.zip")).SequenceEqual(body), "mazmun aynan");
        Check.Eq(Save(folder, "Vazifa.zip", body), "Vazifa.zip", "bir xil fayl qayta saqlanmaydi (qayta yetkazish)");
        Check.True(Listing(folder).SequenceEqual(["Vazifa.zip"]), "'(2)' nusxasi yaratilmadi, vaqtinchalik fayl qolmadi");

        File.WriteAllText(Path.Combine(folder, "Vazifa.zip"), "o'quvchining ishi");
        Check.Eq(Save(folder, "Vazifa.zip", body), "Vazifa (2).zip", "mavjud fayl ustiga yozilmaydi: ' (2)'");
        Check.Eq(File.ReadAllText(Path.Combine(folder, "Vazifa.zip")), "o'quvchining ishi", "o'quvchi fayli o'zgarmadi");
        Check.Eq(Save(folder, "Vazifa.zip", body), "Vazifa (2).zip", "oldingi ' (2)' bir xil bo'lsa saqlangan hisoblanadi");
        Directory.CreateDirectory(Path.Combine(folder, "papka"));
        Check.Eq(Save(folder, "papka", body), "papka (2)", "papka bilan band nom: keyingi raqam");

        Check.Eq(Save(folder, "..\\..\\evil.exe", body), ".._.._evil.exe", "yo'l ajratgichlari nom ichida qoladi");
        Check.Eq(Save(folder, "../../x", body), ".._.._x", "Unix yo'li ham");
        Check.True(Listing(root).SequenceEqual(["NetSchool"]), "papkadan tashqariga hech narsa yozilmadi");

        var before = Listing(folder);
        Check.Throws<InvalidDataException>(() =>
        {
            using var save = FolderSave.Open(folder, "yomon.bin", 3, Sha([1, 2, 3]));
            save.Write([1, 2, 4]);
            save.Commit();
        }, "SHA-256 mos emas: saqlanmaydi");
        Check.Throws<InvalidDataException>(() =>
        {
            using var save = FolderSave.Open(folder, "qisqa.bin", 3, Sha([1, 2, 3]));
            save.Write([1]);
            save.Commit();
        }, "to'liq kelmagan fayl saqlanmaydi");
        Check.Throws<InvalidDataException>(() =>
        {
            using var save = FolderSave.Open(folder, "katta.bin", 2, Sha([1, 2]));
            save.Write([1, 2, 3]);
        }, "e'londan ko'p bayt rad etiladi");
        using (var half = FolderSave.Open(folder, "yarim.bin", 3, Sha([1, 2, 3]))) half.Write([1]);
        Check.True(Listing(folder).SequenceEqual(before), "xato va bekor qilishdan keyin vaqtinchalik fayl qolmaydi");

        var stale = Path.Combine(folder, ".ns-" + new string('0', 32) + ".part");
        File.WriteAllText(stale, "eski");
        File.SetLastWriteTimeUtc(stale, DateTime.UtcNow.AddDays(-2));
        Save(folder, "yangi.bin", [5]);
        Check.True(!File.Exists(stale), "o'tgan safardan qolgan vaqtinchalik fayl tozalanadi");
        Directory.Delete(root, true);
    }

    private sealed class FakeSaver(string folder) : IFileSaver
    {
        public bool Ready { get; set; } = true;
        public List<string> Saved { get; } = [];
        public Exception? Fail { get; set; }

        public async Task<string> SaveAsync(string name, long size, string sha256, Stream content, CancellationToken ct)
        {
            if (Fail is { } error) throw error;
            var body = new MemoryStream();
            await content.CopyToAsync(body, ct);
            var saved = Save(folder, name, body.ToArray(), 64 * 1024);
            Saved.Add(saved);
            return saved;
        }
    }

    private static JsonElement Payload(Guid fileId, string name, long size, string sha, string extra = "") =>
        JsonDocument.Parse($$"""{"fileId":"{{fileId}}","name":{{JsonSerializer.Serialize(name)}},"size":{{size}},"sha256":"{{sha}}"{{extra}}}""").RootElement.Clone();

    private static (TestHub Hub, HubClient Client) Server(Func<TestRequest, TestReply> handler)
    {
        var ca = TestCa.Create("Files CA");
        var hub = new TestHub(ca.Issue("localhost"), handler);
        var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        return (hub, client);
    }

    private static async Task Receiving()
    {
        var body = RandomNumberGenerator.GetBytes(200_000);
        var id = Guid.NewGuid();
        var cut = false;
        var (hub, client) = Server(r => r.Path != $"/api/v1/device/files/{id}" ? new TestReply(404, [])
            : cut ? new TestReply(200, body[..(body.Length / 2)]) { DeclaredLength = body.Length } : new TestReply(200, body));
        await using var _ = hub;
        using var __ = client;
        var dir = Path.Combine(Temp(), "files");
        var folder = Temp();
        var saver = new FakeSaver(folder);
        var command = Guid.NewGuid();
        // Qulagan jarayondan qolgan yarim fayl keyingi yetkazishni yiqitmaydi.
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "eski.part"), "x");
        var files = new LessonFiles(client, dir, saver);
        Check.True(Listing(dir).Length == 0, "ishga tushganda qolgan .part fayllar o'chiriladi");
        File.WriteAllText(Path.Combine(dir, $"{command}.part"), "yarim");

        Task<string> Receive(JsonElement payload) => files.ReceiveAsync(command, payload, CancellationToken.None);
        var good = Payload(id, "Vazifa 1.docx", body.Length, Sha(body));
        Check.Eq(await Receive(good), "Vazifa 1.docx", "fayl yuklandi va saqlandi");
        Check.True(File.ReadAllBytes(Path.Combine(folder, "Vazifa 1.docx")).SequenceEqual(body), "saqlangan mazmun aynan");
        Check.True(Listing(dir).Length == 0, "xizmat nusxasi o'chirildi");

        cut = true;
        var broken = await Check.ThrowsAsync<HubException>(() => Receive(Payload(id, "uzilgan.bin", body.Length, Sha(body))), "o'rtada uzilgan yuklab olish");
        Check.True(broken.IsTransient, "uzilish vaqtinchalik (natija yozilmaydi)");
        Check.True(Listing(dir).Length == 0 && !File.Exists(Path.Combine(folder, "uzilgan.bin")), "uzilishdan keyin hech narsa qolmaydi");
        cut = false;

        await Check.ThrowsAsync<InvalidDataException>(() => Receive(Payload(id, "x.bin", body.Length, new string('0', 64))), "noto'g'ri SHA-256 saqlanmaydi");
        await Check.ThrowsAsync<InvalidDataException>(() => Receive(Payload(id, "x.bin", body.Length - 1, Sha(body))), "e'londan katta javob uziladi");
        Check.True(Listing(dir).Length == 0 && saver.Saved.Count == 1, "yaroqsiz yuklab olish UI ga bormaydi");

        saver.Ready = false;
        var requests = hub.Requests.Count;
        await Check.ThrowsAsync<TransientDeliveryException>(() => Receive(good), "UI ulanmagan: vaqtinchalik");
        Check.Eq(hub.Requests.Count, requests, "UI ulanmagan: hubdan yuklab olinmaydi");
        saver.Ready = true;

        var full = new LessonFiles(client, dir, saver, _ => 1000);
        var disk = await Check.ThrowsAsync<IOException>(() => full.ReceiveAsync(command, good, CancellationToken.None), "bo'sh joy yetmasa yuklanmaydi");
        Check.Eq(disk.HResult & 0xFFFF, 112, "disk to'la xatosi (ERROR_DISK_FULL)");
        Check.Eq(hub.Requests.Count, requests, "joy yo'q: hubdan yuklab olinmaydi");

        foreach (var (payload, why) in new[]
        {
            (Payload(id, "a.bin", body.Length, Sha(body), ",\"path\":\"C:\\\\x\""), "ortiqcha maydon"),
            (Payload(id, "", body.Length, Sha(body)), "bo'sh nom"),
            (Payload(id, new string('n', 201), body.Length, Sha(body)), "201 belgili nom"),
            (Payload(id, "a\u0001.bin", body.Length, Sha(body)), "boshqaruv belgisi"),
            (Payload(id, "a\u202E.bin", body.Length, Sha(body)), "yo'nalish belgisi"),
            (Payload(id, "a.bin", 0, Sha(body)), "nol hajm"),
            (Payload(id, "a.bin", int.MaxValue + 1L, Sha(body)), "2 GiB dan katta"),
            (Payload(id, "a.bin", body.Length, "ABC"), "yaroqsiz sha256"),
            (JsonDocument.Parse($$"""{"fileId":"../../x","name":"a","size":1,"sha256":"{{Sha(body)}}"}""").RootElement.Clone(), "UUID bo'lmagan fileId"),
            (JsonDocument.Parse("""{"name":"a","size":1}""").RootElement.Clone(), "maydon yetishmaydi"),
        })
            await Check.ThrowsAsync<InvalidDataException>(() => Receive(payload), $"yaroqsiz payload: {why}");
        Check.Eq(hub.Requests.Count, requests, "yaroqsiz payload hubga so'rov yubormaydi");
    }

    // `CommandProcessor` bilan: uzilish natija yozmaydi, disk to'lsa bildirishnoma va `failed/error`, muvaffaqiyatda `succeeded`.
    private static async Task ReceivingThroughCommands()
    {
        var body = RandomNumberGenerator.GetBytes(50_000);
        var id = Guid.NewGuid();
        var cut = true;
        var (hub, client) = Server(_ => cut ? new TestReply(200, body[..100]) { DeclaredLength = body.Length } : new TestReply(200, body));
        await using var _ = hub;
        using var __ = client;
        var saver = new FakeSaver(Temp());
        var files = new LessonFiles(client, Temp(), saver);
        await using var rig = Rig.Create(files);
        var payload = Payload(id, "dars.bin", body.Length, Sha(body)).GetRawText();
        var command = Rig.Command("file.deliver", "1", payload);
        var commandId = Rig.IdOf(command);
        await rig.Processor.HandleBatchAsync([command], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.True(rig.Outcomes.Get(commandId) == null && rig.Statuses(commandId).SequenceEqual(["acknowledged"]), "uzilgan yuklash: natija yozilmadi");
        cut = false;
        await rig.Processor.HandleBatchAsync([command], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.Eq(rig.Outcomes.Get(commandId), Outcome.Succeeded, "qayta yetkazishda saqlandi");
        Check.True(saver.Saved.SequenceEqual(["dars.bin"]), "bitta fayl");
        Check.True(rig.Ui.Notices.Any(n => n.Kind == NoticeKind.FileReceived && n.Name == "dars.bin"), "o'quvchiga bildirishnoma");

        saver.Fail = LessonFiles.DiskFull();
        var second = Rig.Command("file.deliver", "2", payload);
        await rig.Processor.HandleBatchAsync([second], CancellationToken.None);
        await rig.Processor.DrainAsync();
        Check.Eq(rig.Outcomes.Get(Rig.IdOf(second)), Outcome.Error, "disk to'la: failed/error");
        Check.True(rig.Ui.Notices.Any(n => n.Kind == NoticeKind.DiskFull), "disk to'la: bildirishnoma");
    }

    private static List<StudentNotice> notices = [];

    private static SubmissionQueue Queue(HubClient client, string dir, long max = 1L << 30) =>
        new(client, dir, r => { lock (notices) notices.Add(new StudentNotice(r.Kind, r.Name)); },
            new SubmissionQueueOptions { MaxTotalBytes = max, BackoffMin = TimeSpan.FromMilliseconds(20), BackoffMax = TimeSpan.FromMilliseconds(60) });

    private static bool Send(SubmissionQueue queue, long transfer, Guid lesson, string name, byte[] body, int chunk = SubmissionQueue.ChunkBytes)
    {
        for (var at = 0; at < body.Length; at += chunk)
            if (!queue.Accept(Owner, transfer, lesson, name, body.Length, at, body.AsSpan(at, Math.Min(chunk, body.Length - at)))) return false;
        return body.Length > 0;
    }

    private static void Accepting()
    {
        var (hub, client) = Server(_ => new TestReply(500, []));
        using var __ = client;
        var dir = Path.Combine(Temp(), "submissions");
        notices = [];
        var queue = Queue(client, dir, max: 3000);
        var body = RandomNumberGenerator.GetBytes(1000);
        Check.True(Send(queue, 1, Lesson, "Ishim.txt", body, 300), "bo'laklar qabul qilindi");
        Check.Eq(queue.Count, 1, "navbatda bitta yozuv");
        var entry = Directory.GetDirectories(dir).Single();
        Check.True(Guid.TryParse(Path.GetFileName(entry), out _), "katalog nomi xizmat bergan UUID");
        Check.True(File.ReadAllBytes(Path.Combine(entry, "data")).SequenceEqual(body), "data aynan");
        using (var meta = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(entry, "meta.json"))))
            Check.True(meta.RootElement.GetProperty("lessonId").GetGuid() == Lesson && meta.RootElement.GetProperty("sha256").GetString() == Sha(body) &&
                meta.RootElement.GetProperty("name").GetString() == "Ishim.txt" && meta.RootElement.GetProperty("size").GetInt64() == 1000, "meta: dars, nom, hajm, xizmat hisoblagan SHA-256");

        Check.True(Send(queue, 2, Lesson, "Ishim.txt", body) && queue.Count == 1, "aynan shu fayl ikkinchi nusxa bo'lmaydi");
        Check.True(Send(queue, 3, Lesson, "..\\..\\x/y/Ikkinchi\u0007\u202E.txt", body) && queue.Count == 2, "ikkinchi topshiriq");
        var names = Directory.GetDirectories(dir).Select(d => JsonDocument.Parse(File.ReadAllBytes(Path.Combine(d, "meta.json"))).RootElement.GetProperty("name").GetString());
        Check.True(names.Contains("Ikkinchi__.txt"), "nom: faqat oxirgi qism, boshqaruv/yo'nalish belgilari almashtiriladi");

        notices = [];
        Check.True(!Send(queue, 4, Lesson, "katta.bin", RandomNumberGenerator.GetBytes(1001)), "jami chegaradan oshsa rad etiladi");
        Check.True(queue.Count == 2 && Directory.GetDirectories(dir).Length == 2 && notices.Single().Kind == NoticeKind.SubmitFailed, "rad etilgani yozilmaydi, bildirishnoma");
        Check.True(!queue.Accept(Owner, 5, Lesson, "n", 0, 0, []), "nol hajm rad etiladi");
        Check.True(!queue.Accept(Owner, 6, Lesson, "n", -1, 0, [1]), "manfiy hajm rad etiladi");

        Check.True(queue.Accept(Owner, 7, Lesson, "s", 10, 0, [1, 2, 3, 4]), "yangi o'tkazma boshlandi");
        Check.True(!queue.Accept(Owner, 99, Lesson, "s", 10, 4, [5]), "begona o'tkazma bo'lagi rad etiladi");
        Check.True(!queue.Accept(Stranger, 7, Lesson, "s", 10, 4, [5]), "boshqa foydalanuvchi shu raqamli o'tkazmaga bayt qo'sha olmaydi");
        Check.True(!queue.Accept(Owner, 7, Lesson, "s", 10, 6, [5]), "o'tkazib yuborilgan offset rad etiladi");
        Check.True(!queue.Accept(Owner, 7, Lesson, "s", 10, 4, [5]), "rad etilgandan keyin o'tkazma davom etmaydi");
        Check.True(queue.Accept(Owner, 8, Lesson, "s", 4, 0, [1, 2]) && !queue.Accept(Owner, 8, Lesson, "s", 4, 2, [3, 4, 5]), "e'londan ortiq bayt rad etiladi");
        Check.True(queue.Accept(Owner, 9, Lesson, "s", 4, 0, [1, 2]) && !queue.Accept(Owner, 9, Checks.OtherLesson, "s", 4, 2, [3, 4]), "o'rtada dars almashtirilmaydi");
        Check.True(queue.Accept(Owner, 10, Lesson, "s", 4, 0, [1, 2]), "yarim o'tkazma");
        queue.Abandon();
        Check.True(!queue.Accept(Owner, 10, Lesson, "s", 4, 2, [3, 4]) && Directory.GetDirectories(dir).Length == 2, "uzilgan o'tkazma o'chiriladi");

        // Qayta ishga tushish: faqat tugallangan yozuvlar qoladi.
        var partial = Directory.CreateDirectory(Path.Combine(dir, Guid.NewGuid().ToString())).FullName;
        File.WriteAllBytes(Path.Combine(partial, "data"), [1]);
        var wrong = Directory.GetDirectories(dir).First(d => File.Exists(Path.Combine(d, "meta.json")));
        File.AppendAllText(Path.Combine(wrong, "data"), "ortiqcha");
        var again = Queue(client, dir);
        Check.True(again.Count == 1 && Directory.GetDirectories(dir).Length == 1, "meta'siz va hajmi mos kelmagan katalog o'chiriladi");
    }

    private sealed class FilesHub
    {
        public ConcurrentQueue<JsonElement> Declares { get; } = new();
        public ConcurrentQueue<(string Path, byte[] Body)> Puts { get; } = new();
        public Func<int, TestReply> Declare { get; set; } = _ => Declared("created");
        public Func<TestReply> Put { get; set; } = () => new TestReply(204, []);
        public static readonly Guid Id = Guid.Parse("11111111-2222-4333-8444-555555555555");
        private int _declares;

        public static TestReply Declared(string status) => TestReply.Json(200, $$"""{"id":"{{Id}}","status":"{{status}}"}""");

        public static TestReply Error(int status, string code, string? reason = null) =>
            TestReply.Json(status, $$$"""{"error":{"code":"{{{code}}}","message":"x"{{{(reason == null ? "" : $",\"reason\":\"{reason}\"")}}}}}""");

        public TestReply Reply(TestRequest r)
        {
            if (r.Method == "POST" && r.Path == "/api/v1/device/files")
            {
                Declares.Enqueue(JsonDocument.Parse(r.Body).RootElement.Clone());
                return Declare(Interlocked.Increment(ref _declares));
            }
            if (r.Method == "PUT")
            {
                Puts.Enqueue((r.Path, r.Body));
                return Put();
            }
            return new TestReply(404, []);
        }
    }

    private static async Task<(FilesHub Sim, string Dir)> Upload(Action<FilesHub> arrange, byte[] body, NoticeKind expected, string name)
    {
        var sim = new FilesHub();
        arrange(sim);
        var (hub, client) = Server(sim.Reply);
        await using var _ = hub;
        using var __ = client;
        var dir = Temp();
        notices = [];
        var queue = Queue(client, dir);
        Check.True(Send(queue, 1, Lesson, "ish.bin", body), "navbatga qo'yildi");
        queue.Start();
        await Checks.Eventually(() => { lock (notices) return notices.Any(n => n.Kind == expected); }, name);
        await queue.StopAsync();
        foreach (var result in queue.Results(Owner)) queue.Delivered(Owner, result.Id!.Value);
        Check.True(queue.Count == 0 && Directory.GetDirectories(dir).Length == 0, $"{name}: navbat bo'shadi, yetkazilgan natija o'chdi");
        return (sim, dir);
    }

    private static async Task Uploading()
    {
        var body = RandomNumberGenerator.GetBytes(300_000);

        var (created, _) = await Upload(_ => { }, body, NoticeKind.Submitted, "created: PUT va 'topshirildi'");
        var declare = created.Declares.Single();
        Check.True(declare.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal).SequenceEqual(["lessonId", "name", "sha256", "size"]) &&
            declare.GetProperty("lessonId").GetGuid() == Lesson && declare.GetProperty("sha256").GetString() == Sha(body), "e'lon shakli hub shartnomasiga mos");
        var put = created.Puts.Single();
        Check.True(put.Path == $"/api/v1/device/files/{FilesHub.Id}/content" && put.Body.SequenceEqual(body), "butun fayl PUT qilindi");

        var (pending, _) = await Upload(h => h.Declare = _ => FilesHub.Declared("pending"), body, NoticeKind.Submitted, "pending: butun fayl qayta PUT");
        Check.True(pending.Puts.Single().Body.SequenceEqual(body), "pending: so'rovsiz davom etadi");

        var (ready, _) = await Upload(h => h.Declare = _ => FilesHub.Declared("ready"), body, NoticeKind.Submitted, "ready: allaqachon topshirilgan");
        Check.True(ready.Puts.IsEmpty, "ready: PUT yo'q");

        var (ended, _) = await Upload(h => h.Declare = _ => FilesHub.Error(403, "scope_denied"), body, NoticeKind.SubmitLessonEnded, "403: dars tugagan, tashlanadi");
        Check.True(ended.Declares.Count == 1 && ended.Puts.IsEmpty, "403: qayta urinilmaydi, PUT yo'q");
        await Upload(h => h.Put = () => FilesHub.Error(403, "scope_denied"), body, NoticeKind.SubmitLessonEnded, "PUT 403: tashlanadi");
        await Upload(h => h.Declare = _ => FilesHub.Error(409, "conflict", "lesson_ended"), body, NoticeKind.SubmitLessonEnded, "409: tashlanadi");
        await Upload(h => h.Declare = _ => FilesHub.Error(409, "conflict", "quota_exceeded"), body, NoticeKind.SubmitFailed, "409 kvota: 'dars tugagan' emas");
        await Upload(h => h.Declare = _ => FilesHub.Error(400, "validation_failed"), body, NoticeKind.SubmitFailed, "400: tashlanadi");

        var (retried, _) = await Upload(h => h.Declare = n => n < 3 ? FilesHub.Error(500, "internal") : FilesHub.Declared("created"), body, NoticeKind.Submitted, "5xx: qayta urinib topshirildi");
        Check.True(retried.Declares.Count == 3 && retried.Declares.All(d => d.GetProperty("lessonId").GetGuid() == Lesson), "har urinish declare'dan, asl lessonId bilan");
        var (refused, _) = await Upload(h => h.Declare = n => n < 3 ? FilesHub.Error(401, "unauthenticated") : FilesHub.Declared("ready"), body, NoticeKind.Submitted, "401 vaqtinchalik");
        Check.True(refused.Declares.Count >= 3, "401: tashlanmaydi");
    }

    private static async Task Restarting()
    {
        var body = RandomNumberGenerator.GetBytes(10_000);
        var sim = new FilesHub();
        var (hub, client) = Server(sim.Reply);
        await using var _ = hub;
        using var __ = client;
        var dir = Temp();
        notices = [];
        hub.Down = true;
        var first = Queue(client, dir);
        Send(first, 1, Lesson, "a.bin", body);
        Send(first, 2, Checks.OtherLesson, "b.bin", body);
        first.Start();
        await Task.Delay(300);
        await first.StopAsync();
        Check.True(first.Count == 2 && notices.Count == 0, "hub yo'q: navbat saqlanadi");
        Check.True(!Send(first, 3, Lesson, "c.bin", body), "to'xtatilgan navbat yangi topshiriq olmaydi");
        hub.Down = false;
        var second = Queue(client, dir);
        Check.Eq(second.Count, 2, "qayta ishga tushganda navbat tiklandi");
        second.Start();
        await Checks.Eventually(() => second.Count == 0, "avtomatik davom etdi");
        await second.StopAsync();
        Check.True(sim.Declares.Select(d => (d.GetProperty("name").GetString(), d.GetProperty("lessonId").GetGuid())).SequenceEqual([("a.bin", Lesson), ("b.bin", Checks.OtherLesson)]),
            "navbat tartibda, har biri o'z asl darsi bilan");
    }

    // Natija egasiga bog'langan va egasi tasdiqlaguncha diskda turadi (xizmat qayta ishga tushsa ham).
    private static async Task Outcomes()
    {
        var sim = new FilesHub();
        var (hub, client) = Server(sim.Reply);
        await using var _ = hub;
        using var __ = client;
        var dir = Temp();
        notices = [];
        var first = Queue(client, dir);
        Send(first, 1, Lesson, "ish.bin", [1, 2, 3]);
        var entry = Directory.GetDirectories(dir).Single();
        first.Start();
        await Checks.Eventually(() => first.Results(Owner).Count == 1, "natija egasini kutib turadi");
        await first.StopAsync();
        var result = first.Results(Owner).Single();
        Check.True(result is { Kind: NoticeKind.Submitted, Name: "ish.bin", Id: not null } && result.Owner == Owner, "natija: turi, fayl nomi, egasi");
        Check.Eq(first.Results(Stranger).Count, 0, "boshqa foydalanuvchiga natija yo'q");
        Check.True(!File.Exists(Path.Combine(entry, "meta.json")) && !File.Exists(Path.Combine(entry, "data")) && File.Exists(Path.Combine(entry, "result.json")),
            "yakunlangan: meta va bayt o'chdi, natija diskda");
        var second = Queue(client, dir);
        Check.Eq(second.Results(Owner).Single(), result, "natija xizmat qayta ishga tushgandan keyin ham saqlanadi");
        second.Delivered(Stranger, result.Id!.Value);
        Check.Eq(Queue(client, dir).Results(Owner).Count, 1, "boshqa foydalanuvchining tasdig'i o'chirmaydi");
        second.Delivered(Owner, result.Id!.Value);
        Check.True(second.Results(Owner).Count == 0 && Directory.GetDirectories(dir).Length == 0, "egasi tasdiqlagach yozuv o'chadi");
    }

    // Yakunlangan yozuv o'chmay qolgan (antivirus ushlab turgan): meta, bayt va natija birga. Qayta e'lon qilinmaydi, "dars tugagan" yolg'oni yo'q.
    private static async Task FinishedIsNotDeclaredAgain()
    {
        var sim = new FilesHub { Declare = _ => FilesHub.Error(403, "scope_denied") };
        var (hub, client) = Server(sim.Reply);
        await using var _ = hub;
        using var __ = client;
        var dir = Temp();
        notices = [];
        var entry = Directory.CreateDirectory(Path.Combine(dir, Guid.NewGuid().ToString())).FullName;
        File.WriteAllBytes(Path.Combine(entry, "data"), [1, 2, 3]);
        JsonFile.Write(Path.Combine(entry, "meta.json"),
            new SubmissionMeta { LessonId = Lesson, Owner = Owner, Name = "ish.bin", Size = 3, Sha256 = Sha([1, 2, 3]), CreatedAt = 1 }, DeviceJson.Default.SubmissionMeta);
        JsonFile.Write(Path.Combine(entry, "result.json"), new SubmissionOutcome { Owner = Owner, Kind = NoticeKind.Submitted, Name = "ish.bin" }, DeviceJson.Default.SubmissionOutcome);
        var queue = Queue(client, dir);
        queue.Start();
        await Task.Delay(300);
        await queue.StopAsync();
        Check.True(sim.Declares.IsEmpty && queue.Count == 0 && notices.Count == 0, "natijasi bor yozuv qayta e'lon qilinmaydi");
        Check.Eq(queue.Results(Owner).Single().Kind, NoticeKind.Submitted, "asl natija saqlanadi");
        Check.True(!File.Exists(Path.Combine(entry, "meta.json")) && !File.Exists(Path.Combine(entry, "data")), "qolib ketgan meta va bayt tozalandi");
    }

    // Agent navbatni ishga tushiradi, to'xtatadi va hub tiklanganda uni uyg'otadi (D05 tiklash ro'yxati).
    private static async Task WithAgent()
    {
        var sim = new FilesHub();
        var (files, filesClient) = Server(sim.Reply);
        await using var _ = files;
        using var __ = filesClient;
        files.Down = true;
        var dir = Temp();
        notices = [];
        // Backoff 60 s: faqat `Poke` uyg'ota oladi.
        var queue = new SubmissionQueue(filesClient, dir, r => { lock (notices) notices.Add(new StudentNotice(r.Kind, r.Name)); },
            new SubmissionQueueOptions { BackoffMin = TimeSpan.FromSeconds(60), BackoffMax = TimeSpan.FromSeconds(60), Rng = new Random(1) });
        Send(queue, 1, Lesson, "a.bin", [1, 2, 3]);
        var network = new FakeNetwork();
        await using var rig = AgentRig.Create(network: network, submissions: queue);
        rig.Sim.Heartbeat = () => AgentRig.HubDown;
        rig.Agent.Start();
        await Task.Delay(500);
        Check.Eq(queue.Count, 1, "hub yo'q: navbatda turibdi");
        files.Down = false;
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.NoLesson);
        await Checks.Eventually(() => queue.Count == 0, "hub tiklandi: agent navbatni backoff'ni kutmay uyg'otdi");
        await rig.Agent.StopAsync();
        Check.True(!queue.Accept(Owner, 2, Lesson, "b.bin", 1, 0, [1]), "agent to'xtagach navbat yopiq");
    }
}
