using System.Text;
using NetSchool.Device;

// `recording-spool.test.ts`, `recording-retention*.test.ts`, `recording-dir.test.ts` (D: tanlash Windows qismida): spool, arxiv, retention.
internal static class SpoolChecks
{
    internal static readonly byte[] Mp4 = [0, 0, 0, 24, .. "ftypisom"u8, 0, 0, 2, 0, .. "isomiso2"u8, .. "payload"u8];
    internal static readonly byte[] WebM = [0x1A, 0x45, 0xDF, 0xA3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    internal const long Now = 1_800_000_000_000;
    internal static readonly TimeSpan Week = TimeSpan.FromDays(7);

    internal static string Temp(string name) => Directory.CreateTempSubdirectory($"ns-{name}-").FullName;

    internal static RecordingSpool NewSpool(out string root)
    {
        root = Temp("spool");
        return new RecordingSpool(Path.Combine(root, "spool"), Path.Combine(root, "archive"), Path.Combine(root, "upload-tmp"));
    }

    public static async Task RunAsync()
    {
        SpoolStore();
        Retention();
        Adoption();
        Legacy();
        await Task.CompletedTask;
    }

    private static void SpoolStore()
    {
        var spool = NewSpool(out var root);
        var older = spool.Add(Checks.Lesson, Now - 5_000, 4_000, Mp4);
        var newer = spool.Add(Checks.Lesson, Now, 3_000, Mp4);
        Check.Eq(older.Key, $"{Now - 5_000}_{(Now - 5_000) / 1000}_4000_{Checks.Lesson}.mp4", "fayl nomi startedAt_seq_durationMs_lessonId.mp4");
        Check.True(spool.List().Select(e => e.Key).SequenceEqual([older.Key, newer.Key]), "ro'yxat eng eskidan");
        Check.True(spool.List()[0] is { LessonId: var lesson, Size: var size, DurationMs: 4_000 } && lesson == Checks.Lesson && size == Mp4.Length, "yozuv maydonlari nomdan, hajmi fayldan");
        Check.Eq(Directory.GetFiles(Path.Combine(root, "upload-tmp")).Length, 0, "upload-tmp da .part qolmaydi (rename)");

        // Bir soniyada ikkita bo'lak: seq qat'iy o'sadi.
        var a = spool.Add(Checks.Lesson, Now + 10_100, 1_000, Mp4);
        var b = spool.Add(Checks.Lesson, Now + 10_900, 1_000, Mp4);
        Check.True(b.Seq == a.Seq + 1, "bir soniyadagi ikkinchi bo'lak seq+1");

        // Yaroqsiz kirish: video emas, bo'sh, katta, noto'g'ri davomiylik.
        Check.Throws<InvalidDataException>(() => spool.Add(Checks.Lesson, Now, 1_000, "not a video file at all"u8), "video bo'lmagan baytlar spool'ga yozilmaydi");
        Check.Throws<InvalidDataException>(() => spool.Add(Checks.Lesson, Now, 1_000, ReadOnlySpan<byte>.Empty), "bo'sh bo'lak rad etiladi");
        Check.Throws<InvalidDataException>(() => spool.Add(Checks.Lesson, Now, 1_000, new byte[RecordingLimits.MaxSegmentBytes + 1]), "32 MiB dan katta bo'lak rad etiladi");
        Check.Throws<InvalidDataException>(() => spool.Add(Checks.Lesson, Now, 0, Mp4), "davomiylik 0 rad etiladi");
        Check.Throws<InvalidDataException>(() => spool.Add(Checks.Lesson, -1, 1_000, Mp4), "startedAt manfiy rad etiladi");

        // Garbage, .part, bo'sh va katalog ro'yxatga kirmaydi; noto'g'ri nomli bo'sh fayl tozalanadi.
        File.WriteAllBytes(Path.Combine(spool.SpoolDir, ".x.part"), Mp4);
        File.WriteAllBytes(Path.Combine(spool.SpoolDir, "garbage.txt"), Mp4);
        File.WriteAllBytes(Path.Combine(spool.SpoolDir, $"1_2_3_{Checks.Lesson}.mp4"), []);
        Directory.CreateDirectory(Path.Combine(spool.SpoolDir, $"9_9_9_{Checks.Lesson}.mp4"));
        Check.Eq(spool.List().Count, 4, "ro'yxat faqat tugallangan, bo'sh emas bo'laklar");
        Check.True(!File.Exists(Path.Combine(spool.SpoolDir, $"1_2_3_{Checks.Lesson}.mp4")), "bo'sh fayl hech qachon yuborilmaydi: tozalandi");

        // Eski WebM bo'lagi ham ro'yxatda (darssiz `none` -> lessonId null).
        File.WriteAllBytes(Path.Combine(spool.SpoolDir, "100_1_500_none.webm"), WebM);
        File.WriteAllBytes(Path.Combine(spool.SpoolDir, $"200_2_500_{Checks.Lesson}.webm"), WebM);
        var legacy = spool.List();
        Check.True(legacy[0].Key == "100_1_500_none.webm" && legacy[0].LessonId == null && legacy[1].LessonId == Checks.Lesson, "eski .webm va darssiz bo'lak (lessonId null) ro'yxatda");

        // Kalit faqat fayl nomi: yo'l ajratgichi spool'dan chiqarmaydi.
        Check.Throws<ArgumentException>(() => spool.OpenRead("../outside.mp4"), "kalitda yo'l ajratgichi rad etiladi");
        Check.Throws<ArgumentException>(() => spool.Remove("a\\b"), "teskari slash rad etiladi");
        spool.Remove("yo'q.mp4");
        Check.True(true, "yo'q kalitni o'chirish xato bermaydi");
        using (var read = spool.OpenRead(older.Key)) Check.Eq(read.Length, (long)Mp4.Length, "OpenRead bo'lak baytlarini beradi");

        // Arxiv: qabul qilingan bo'lak o'chirilmaydi, arxivga ko'chadi.
        spool.Archive(older.Key);
        Check.True(File.Exists(Path.Combine(root, "archive", older.Key)) && !File.Exists(Path.Combine(spool.SpoolDir, older.Key)), "Archive bo'lakni arxiv papkasiga ko'chiradi");
        spool.Archive(older.Key);
        Check.True(true, "yo'qolgan bo'lakni arxivlash xato emas (evict bilan poyga)");
        Check.True(spool.TotalBytes() > 0, "TotalBytes spool hajmini hisoblaydi");
        Directory.Delete(root, true);
    }

    private static string Seg(string dir, long startedAt, int size, string ext = "mp4", string lesson = "")
    {
        var path = Path.Combine(dir, $"{startedAt}_{startedAt / 1000}_1000_{(lesson == "" ? Checks.Lesson.ToString() : lesson)}.{ext}");
        File.WriteAllBytes(path, new byte[size]);
        return path;
    }

    private static void Retention()
    {
        var root = Temp("retention");
        var archive = Directory.CreateDirectory(Path.Combine(root, "a")).FullName;
        var old = Seg(archive, Now - 8 * 86_400_000L, 10);
        var recent = Seg(archive, Now - 6 * 86_400_000L, 10);
        File.WriteAllText(Path.Combine(archive, "notes.txt"), "tegilmaydi");
        Check.Eq(RecordingRetention.Prune([archive], Now, Week, 1 << 20), 1, "7 kundan eski bo'lak o'chirildi");
        Check.True(!File.Exists(old) && File.Exists(recent) && File.Exists(Path.Combine(archive, "notes.txt")), "yangi bo'lak va begona fayl qoldi");

        // Hajm chegarasi: eng eskidan boshlab.
        var a = Seg(archive, Now - 3_000, 400);
        var b = Seg(archive, Now - 2_000, 400);
        var c = Seg(archive, Now - 1_000, 400);
        Check.Eq(RecordingRetention.Prune([archive], Now, Week, 1_000), 2, "cheklovdan oshgan hajm eng eskidan bo'shatildi");
        Check.True(!File.Exists(recent) && !File.Exists(a) && File.Exists(b) && File.Exists(c), "eng eskilari (recent, a) o'chdi, yangilari qoldi");

        // Bir nechta arxiv: umumiy kvota, har katalog bir marta (takroriy yo'l ikki marta sanalmaydi), .webm ham.
        var second = Directory.CreateDirectory(Path.Combine(root, "b")).FullName;
        var legacyOld = Seg(second, Now - 5_000, 700, "webm");
        Check.Eq(RecordingRetention.Prune([archive, second, archive, Path.Combine(archive, "..", "a")], Now, Week, 600), 2, "umumiy kvota: eski .webm va eng eski mp4 o'chdi");
        Check.True(!File.Exists(legacyOld) && !File.Exists(b) && File.Exists(c), "kvota arxivlar bo'ylab eng eskidan");

        // Katalog nomli bo'lak va bog'lanishlar (symlink/junction) hisobga olinmaydi, o'chirilmaydi.
        var dirNamed = Path.Combine(archive, $"{Now - 9 * 86_400_000L}_1_1_{Checks.Lesson}.mp4");
        Directory.CreateDirectory(dirNamed);
        File.WriteAllBytes(Path.Combine(dirNamed, "inner.bin"), new byte[5]);
        var outside = Path.Combine(root, "outside.bin");
        File.WriteAllBytes(outside, new byte[5000]);
        var link = Path.Combine(archive, $"{Now - 9 * 86_400_000L}_2_1_{Checks.Lesson}.mp4");
        File.CreateSymbolicLink(link, outside);
        var dirLink = Directory.CreateSymbolicLink(Path.Combine(root, "linkdir"), archive).FullName;
        Check.Eq(RecordingRetention.Prune([archive, dirLink], Now, Week, 1_000_000), 0, "katalog nomli bo'lak va fayl havolasi o'chirilmaydi");
        Check.True(Directory.Exists(dirNamed) && File.Exists(outside) && File.Exists(link), "havola nishoni va katalog daraxti omon");
        Check.Eq(RecordingRetention.Prune([dirLink], Now, Week, 0), 0, "katalogga havola arxiv hisoblanmaydi");
        Check.True(File.Exists(c), "havola orqali arxiv tozalanmaydi");
        Directory.Delete(dirNamed, true);
        File.Delete(link);

        // Yo'q katalog xato emas; bo'sh yo'l joriy katalogni anglatmaydi.
        Check.Eq(RecordingRetention.Prune([Path.Combine(root, "yo'q"), ""], Now, Week, 0), 0, "yo'q va bo'sh yo'l e'tiborsiz");

        // Birinchi xatodan keyin qolganlari tozalanadi, xato oxirida qaytariladi.
        var locked = Directory.CreateDirectory(Path.Combine(root, "c")).FullName;
        var stale = Seg(locked, Now - 9 * 86_400_000L, 5);
        var good = Directory.CreateDirectory(Path.Combine(root, "d")).FullName;
        var goodStale = Seg(good, Now - 9 * 86_400_000L, 5);
        using (var hold = new FileStream(stale, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            if (OperatingSystem.IsWindows())
            {
                Check.Throws<IOException>(() => RecordingRetention.Prune([locked, good], Now, Week, 1 << 20), "o'chmagan fayl xatosi oxirida qaytariladi");
                Check.True(!File.Exists(goodStale), "xatodan keyin qolgan arxiv tozalandi");
            }
        }
        Directory.Delete(root, true);
    }

    private static void Adoption()
    {
        var spool = NewSpool(out var root);
        var legacy = Directory.CreateDirectory(Path.Combine(root, "legacy", "recordings-spool")).FullName;
        File.WriteAllBytes(Path.Combine(legacy, $"1700000000000_1700000000_60000_{Checks.Lesson}.webm"), WebM);
        File.WriteAllBytes(Path.Combine(legacy, $"1700000060000_1700000060_60000_{Checks.Lesson}.webm"), [.. WebM, .. new byte[100]]);
        File.WriteAllBytes(Path.Combine(legacy, $"1700000120000_1700000120_60000_{Checks.Lesson}.webm"), "MZ not a recording"u8);
        File.WriteAllBytes(Path.Combine(legacy, "evil.exe"), WebM);
        File.WriteAllBytes(Path.Combine(legacy, "1700000180000_1_1_none.webm"), WebM);
        var outside = Path.Combine(root, "secret.webm");
        File.WriteAllBytes(outside, WebM);
        File.CreateSymbolicLink(Path.Combine(legacy, $"1700000240000_1700000240_60000_{Checks.Lesson}.webm"), outside);
        var big = Path.Combine(legacy, $"1700000300000_1700000300_60000_{Checks.Lesson}.webm");
        using (var f = new FileStream(big, FileMode.Create)) { f.Write(WebM); f.SetLength(RecordingLimits.MaxSegmentBytes + 1); }

        var adopted = RecordingRetention.Adopt([legacy, Path.Combine(root, "yo'q")], spool);
        var names = spool.List().Select(e => e.Key).ToList();
        Check.Eq(adopted, 3, "eski spool'dan 3 ta yaroqli bo'lak qabul qilindi (darssiz ham, yuborilmaydi: lessonId null)");
        Check.True(names.Count == 3 && names.All(n => n.EndsWith(".webm", StringComparison.Ordinal)), "qabul qilingan bo'laklar .webm bilan spool'da");
        Check.True(Directory.GetFiles(legacy).Length == 4 && File.Exists(outside) && File.Exists(Path.Combine(legacy, "evil.exe")), "yaroqsiz, havola va katta fayl joyida qoldi, boshqa narsa o'chmadi");
        Check.True(!File.Exists(Path.Combine(legacy, $"1700000000000_1700000000_60000_{Checks.Lesson}.webm")), "qabul qilingan manba o'chirildi");
        Check.Eq(RecordingRetention.Adopt([legacy], spool), 0, "qayta qabul qilish: yangi bo'lak yo'q");
        Directory.Delete(root, true);
    }

    private static void Legacy()
    {
        var root = Temp("legacy");
        var users = Directory.CreateDirectory(Path.Combine(root, "Users")).FullName;
        var d = Directory.CreateDirectory(Path.Combine(root, "yozuvlar")).FullName;
        // Foydalanuvchi profillari: AppData\Roaming\netschool-companion\recordings-*.
        foreach (var user in new[] { "ali", "vali" })
        {
            var data = Directory.CreateDirectory(Path.Combine(users, user, "AppData", "Roaming", "netschool-companion")).FullName;
            Directory.CreateDirectory(Path.Combine(data, "recordings-spool"));
            Directory.CreateDirectory(Path.Combine(data, "recordings-archive"));
        }
        Directory.CreateDirectory(Path.Combine(users, "bez-companion", "AppData", "Roaming"));
        // Faqat yangi bo'lmagan: xizmatning o'z papkasi, memo, tasodifiy nom.
        var own = Directory.CreateDirectory(Path.Combine(d, "ali-0123456789ab")).FullName;
        Directory.CreateDirectory(Path.Combine(own, "recordings-spool"));
        Directory.CreateDirectory(Path.Combine(own, "recordings-archive"));
        Directory.CreateDirectory(Path.Combine(d, "service", "spool"));
        Directory.CreateDirectory(Path.Combine(d, "xyz-nothex"));
        Directory.CreateDirectory(Path.Combine(d, "ali-0123456789AB"));
        var elsewhere = Directory.CreateDirectory(Path.Combine(root, "elsewhere", "recordings-spool")).FullName;
        File.WriteAllText(Path.Combine(users, "ali", "AppData", "Roaming", "netschool-companion", "recordings-dir.txt"), Path.Combine(root, "elsewhere"));
        var link = Directory.CreateSymbolicLink(Path.Combine(d, "vali-ffffffffffff"), Path.Combine(root, "elsewhere")).FullName;

        var found = RecordingRetention.FindLegacy(users, d);
        var spools = found.Spools.Select(p => Path.GetRelativePath(root, p).Replace('\\', '/')).Order().ToList();
        Check.True(spools.SequenceEqual(["Users/ali/AppData/Roaming/netschool-companion/recordings-spool", "Users/vali/AppData/Roaming/netschool-companion/recordings-spool", "yozuvlar/ali-0123456789ab/recordings-spool"]),
            "eski spool'lar: har profil va D: ildizining `<nom>-<12 hex>` bolalari");
        Check.Eq(found.Archives.Count, 3, "eski arxivlar xuddi shunday");
        Check.True(!found.Spools.Contains(elsewhere) && !found.Spools.Concat(found.Archives).Any(p => p.StartsWith(link, StringComparison.Ordinal)), "memo (o'quvchi yozadigan fayl) va havola yo'l ko'rsata olmaydi");
        Check.True(!found.Spools.Concat(found.Archives).Any(p => p.Contains("service", StringComparison.Ordinal)), "xizmatning o'z papkasi eski ro'yxatga kirmaydi");
        var missing = RecordingRetention.FindLegacy(Path.Combine(root, "yo'q"), Path.Combine(root, "yo'q2"));
        Check.True(missing.Spools.Count == 0 && missing.Archives.Count == 0, "profillar ildizi yoki D: yo'q: bo'sh ro'yxat, xato yo'q");
        Directory.Delete(root, true);
    }
}
