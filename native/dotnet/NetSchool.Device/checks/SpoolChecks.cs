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
        Maintenance();
        OldDisk();
        WrongClock();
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

    // Yozuv boshqa diskka o'tgan: eski diskdagi video va yuborilmagan bo'laklar faqat 7 kunda o'chadi (xizmat qayta ishga tushmasa ham).
    private static void OldDisk()
    {
        const long day = 86_400_000L;
        var spool = NewSpool(out var root);
        Directory.CreateDirectory(spool.ArchiveDir);
        var current = Seg(spool.ArchiveDir, Now - 3 * day, 10, "webm");
        var (oldSpool, oldArchive) = (Directory.CreateDirectory(Path.Combine(root, "old-spool")).FullName, Directory.CreateDirectory(Path.Combine(root, "old-archive")).FullName);
        string Video(string name, long at, long size = 10)
        {
            var path = Path.Combine(oldArchive, name);
            using (var file = File.Create(path)) file.SetLength(size);
            File.SetLastWriteTimeUtc(path, DateTimeOffset.FromUnixTimeMilliseconds(at).UtcDateTime);
            return path;
        }
        var video = Video("2027-01-07_imtihon.mp4", Now - 8 * day);
        // Katta yosh video (Windows'da siyrak emas): hajm uchun o'chmaydi va hozirgi arxivni ham siqib chiqarmaydi.
        var young = Video("2027-01-12_imtihon.mp4", Now - 2 * day, OperatingSystem.IsWindows() ? 10 : 3L << 30);
        var (unsentOld, unsent) = (Seg(oldSpool, Now - 8 * day, 10), Seg(oldSpool, Now - 2 * day, 10));
        // Yarim yozilgan qoldiq (yozish paytida tok o'chdi).
        var oldTmp = Directory.CreateDirectory(Path.Combine(root, "old-tmp")).FullName;
        string Part(string name, long at)
        {
            var path = Path.Combine(oldTmp, name);
            File.WriteAllBytes(path, Mp4);
            File.SetLastWriteTimeUtc(path, DateTimeOffset.FromUnixTimeMilliseconds(at).UtcDateTime);
            return path;
        }
        var (partOld, part) = (Part("a.part", Now - 8 * day), Part("b.part", Now - 2 * day));
        var now = Now;
        var logs = new List<string>();
        Func<string[]> leftovers = () => [];
        var maintenance = new RecordingMaintenance(spool, () => now, logs.Add, free: () => 0, leftovers: () => leftovers());
        maintenance.RunOnce();
        Check.True(File.Exists(video) && File.Exists(unsentOld) && logs.Count == 0, "eski papka berilmasa hech narsa o'chmaydi");
        leftovers = () => [oldSpool, oldArchive, oldTmp];
        maintenance.RunOnce();
        Check.True(!File.Exists(video) && !File.Exists(unsentOld) && !File.Exists(partOld), "eski diskda 7 kundan o'tgan video, yuborilmagan bo'lak va .part o'chdi");
        Check.True(File.Exists(young) && File.Exists(unsent) && File.Exists(part) && File.Exists(current) && logs.Count == 0, "eski diskdagi yosh 3 GiB video qoldi va hozirgi arxivni o'chirtirmadi");
        now += 5 * day + 1; // eski diskdagi hammasining muddati o'tgan
        leftovers = () => throw new UnauthorizedAccessException("ishonchsiz");
        maintenance.RunOnce();
        Check.True(File.Exists(young) && File.Exists(unsent) && File.Exists(part) && !File.Exists(current) && logs is ["recording: old disk prune failed (UnauthorizedAccessException)"],
            "eski papka ishonchsiz: unga tegilmaydi, sabab jurnalda, hozirgi arxiv baribir tozalandi");
        leftovers = () => [oldSpool, oldArchive, oldTmp];
        maintenance.RunOnce();
        Check.True(!File.Exists(young) && !File.Exists(unsent) && !File.Exists(part), "xizmat to'xtamasa ham muddati kelgani keyingi soatlik o'tishda o'chadi");
        Directory.Delete(root, true);
    }

    // Kompyuter sanasi noto'g'ri: yozuv vaqti hub soatida, muddat esa kompyuter soatida sanalsa bugungi video ham o'chardi.
    private static void WrongClock()
    {
        const long day = 86_400_000L;
        var spool = NewSpool(out var root);
        string Video(string name, long at)
        {
            var path = Path.Combine(spool.ArchiveDir, name);
            Directory.CreateDirectory(spool.ArchiveDir);
            File.WriteAllBytes(path, Mp4);
            File.SetLastWriteTimeUtc(path, DateTimeOffset.FromUnixTimeMilliseconds(at).UtcDateTime);
            return path;
        }
        var (old, yesterday, today) = (Video("2027-01-06_imtihon.mp4", Now - 8 * day), Video("2027-01-13_imtihon.mp4", Now - day), Video("2027-01-14_imtihon.mp4", Now - 1_000));
        long? hub = null;
        var wall = Now + 30 * day;
        var maintenance = new RecordingMaintenance(spool, RecordingRetention.Clock(() => hub, () => wall), free: () => 0);
        maintenance.RunOnce();
        maintenance.RunOnce();
        Check.True(File.Exists(old) && File.Exists(yesterday) && File.Exists(today), "hub vaqti hali noma'lum: birinchi ikki o'tishda muddat bo'yicha hech narsa o'chmaydi");
        hub = Now;
        maintenance.RunOnce();
        Check.True(!File.Exists(old) && File.Exists(yesterday) && File.Exists(today), "kompyuter sanasi 30 kun oldinda: faqat hub soatida 7 kundan o'tgan video o'chdi");
        (hub, wall) = (Now + 30 * day, Now);
        maintenance.RunOnce();
        Check.True(File.Exists(yesterday) && File.Exists(today), "hub vaqti xato bo'lib oldinga ketsa ham yosh video qoladi");
        (hub, wall) = (null, Now + 7 * day - 2_000);
        maintenance.RunOnce();
        Check.True(!File.Exists(yesterday) && File.Exists(today), "hub uzoq vaqt yo'q: muddat kompyuter soati bilan sanaladi, yozuv abadiy qolmaydi");
        Directory.Delete(root, true);
    }

    // SYSTEM xizmati o'quvchi yoza oladigan eski Companion papkalariga hech qachon tegmaydi (junction/object-manager havolasi orqali ixtiyoriy fayl
    // o'chishi mumkin edi): tozalash faqat o'z arxivi. Eski daraxt (eski bo'laklar, canary'ga havola) tozalash o'tishidan keyin ham butun.
    private static void Maintenance()
    {
        Check.True(typeof(RecordingRetention).GetMethod("Adopt") == null && typeof(RecordingRetention).GetMethod("FindLegacy") == null,
            "xizmat kodida eski papkalarni topish va qabul qilish yo'q (SYSTEM o'quvchi papkasiga tegmaydi)");
        var spool = NewSpool(out var root);
        var canary = Directory.CreateDirectory(Path.Combine(root, "canary")).FullName;
        var canaryFile = Path.Combine(canary, $"{Now - 20 * 86_400_000L}_1_1_{Checks.Lesson}.mp4");
        File.WriteAllBytes(canaryFile, new byte[100]);
        var legacy = Directory.CreateDirectory(Path.Combine(root, "Users", "ali", "AppData", "Roaming", "netschool-companion")).FullName;
        var legacyArchive = Directory.CreateDirectory(Path.Combine(legacy, "recordings-archive")).FullName;
        var legacySpool = Directory.CreateDirectory(Path.Combine(legacy, "recordings-spool")).FullName;
        var oldArchive = Seg(legacyArchive, Now - 9 * 86_400_000L, 10, "webm");
        var unsent = Path.Combine(legacySpool, $"{Now - 1_000}_{(Now - 1_000) / 1000}_1000_{Checks.Lesson}.webm");
        File.WriteAllBytes(unsent, WebM);
        var junction = Directory.CreateSymbolicLink(Path.Combine(root, "D-yozuvlar-ali-0123456789ab"), canary).FullName;
        var logs = new List<string>();

        // O'z arxivi: eskisi o'chadi; o'quvchi yosh fayl ekib o'z arxivimizdagi hisobni buzolmaydi (o'quvchi papkalari hisobga olinmaydi).
        Seg(legacyArchive, Now - 1_000, 10, "webm");
        Directory.CreateDirectory(spool.ArchiveDir);
        var ownOld = Seg(spool.ArchiveDir, Now - 8 * 86_400_000L, 10);
        var ownYoung = Seg(spool.ArchiveDir, Now - 3_600_000L, 10);
        var maintenance = new RecordingMaintenance(spool, () => Now, logs.Add, free: () => 0);
        Check.True(maintenance.RunOnce(), "tozalash o'tishi bajarildi");
        Check.True(!File.Exists(ownOld) && File.Exists(ownYoung), "o'z arxivida 7 kundan eskisi o'chdi, yoshi qoldi");
        Check.True(File.Exists(oldArchive) && File.Exists(unsent) && File.Exists(canaryFile) && Directory.Exists(junction) && logs is ["recording: 2 archived pieces unreadable, not joined"],
            "eski papkalardagi eski fayl, yuborilmagan bo'lak va havola ortidagi canary xizmat tozalashidan keyin ham butun");

        // O'z arxivi hisobi alohida (bo'sh joy 0: chegara 2 GiB): o'quvchi papkasidagi katta yosh fayllar bizning arxivni o'chirtirmaydi.
        var big = Path.Combine(legacyArchive, $"{Now - 500}_1_1_{Checks.Lesson}.webm");
        using (var f = new FileStream(big, FileMode.Create)) f.SetLength(3L << 30);
        Check.True(maintenance.RunOnce() && File.Exists(ownYoung) && File.Exists(big), "o'quvchi papkasidagi 3 GiB fayl bizning arxiv byudjetiga kirmaydi");

        // Papka zanjiri ishonchsiz bo'lib qolsa: yozish, arxivlash va tozalash to'xtaydi (D: ildizi keyinroq o'quvchiga ochilgan holat).
        var trusted = true;
        var guarded = new RecordingSpool(Path.Combine(root, "g-spool"), Path.Combine(root, "g-archive"), Path.Combine(root, "g-tmp"),
            () => { if (!trusted) throw new UnauthorizedAccessException("ishonchsiz"); });
        var entry = guarded.Add(Checks.Lesson, Now, 1_000, Mp4);
        trusted = false;
        Check.Throws<UnauthorizedAccessException>(() => guarded.Add(Checks.Lesson, Now + 5_000, 1_000, Mp4), "ishonchsiz zanjir: yozish rad etiladi");
        Check.Throws<UnauthorizedAccessException>(() => guarded.Archive(entry.Key), "ishonchsiz zanjir: arxivlash rad etiladi");
        Check.True(File.Exists(Path.Combine(guarded.SpoolDir, entry.Key)) && !Directory.Exists(guarded.ArchiveDir), "ishonchsiz zanjir: hech narsa ko'chmadi");
        var guardLogs = new List<string>();
        var guardedOld = Path.Combine(root, "g-archive");
        Directory.CreateDirectory(guardedOld);
        var staleArchive = Seg(guardedOld, Now - 9 * 86_400_000L, 10);
        new RecordingMaintenance(guarded, () => Now, guardLogs.Add).RunOnce();
        Check.True(File.Exists(staleArchive) && guardLogs.Single() == "recording: maintenance failed (UnauthorizedAccessException)", "ishonchsiz zanjir: tozalash o'tishi hech narsani o'chirmaydi, sabab jurnalda");

        // Tekshiruv natijasi `trust` orqali xabar qilinadi (spool ajratiladi / qayta ulanadi).
        var states = new List<bool>();
        var healthy = true;
        var watched = new RecordingSpool(Path.Combine(root, "w-spool"), Path.Combine(root, "w-archive"), Path.Combine(root, "w-tmp"),
            () => { if (!healthy) throw new IOException("zanjir"); });
        var watcher = new RecordingMaintenance(watched, () => Now, trust: states.Add);
        watcher.RunOnce();
        healthy = false;
        watcher.RunOnce();
        healthy = true;
        watcher.RunOnce();
        Check.True(states.SequenceEqual([true, false, true]), "tekshiruv yiqilsa tozalagich spool'ni ajratadi (trust=false), tiklansa qayta ulaydi");

        // upload-tmp o'qilmasa (qolib ketgan .part tozalanmaydi) 7 kunlik arxiv tozalash baribir bajariladi: ikki ish alohida.
        // (nomi 300 belgi: ro'yxat o'qish PathTooLongException (IOException) beradi.)
        var broken = new RecordingSpool(Path.Combine(root, "t-spool"), Path.Combine(root, "t-archive"), Path.Combine(root, new string('t', 300)));
        Directory.CreateDirectory(broken.ArchiveDir);
        var brokenOld = Seg(broken.ArchiveDir, Now - 9 * 86_400_000L, 10);
        var brokenLogs = new List<string>();
        new RecordingMaintenance(broken, () => Now, brokenLogs.Add).RunOnce();
        Check.True(!File.Exists(brokenOld) && brokenLogs.Count(l => l.StartsWith("recording: temp cleanup failed", StringComparison.Ordinal)) == 1,
            "upload-tmp o'qilmasa sabab jurnalga yoziladi va eski arxiv fayli baribir o'chadi (tozalash ishlari bir-biriga bog'liq emas)");

        // upload-tmp: qolib ketgan `.part` birinchi o'tishda tozalanadi, yozilayotgani (yangi) keyingi o'tishlarda saqlanadi; hajmga kiradi.
        var tmp = Path.Combine(root, "upload-tmp");
        Directory.CreateDirectory(tmp);
        var orphan = Path.Combine(tmp, "dead.part");
        File.WriteAllBytes(orphan, new byte[500]);
        Check.True(spool.TotalBytes() >= 500, ".part fayllar spool hajmiga kiradi");
        new RecordingMaintenance(spool, () => Now).RunOnce();
        Check.True(!File.Exists(orphan), "ishga tushgandagi birinchi o'tishda qolib ketgan .part o'chirildi");
        var live = new RecordingMaintenance(spool, () => Now);
        live.RunOnce();
        var writing = Path.Combine(tmp, "live.part");
        File.WriteAllBytes(writing, new byte[10]);
        live.RunOnce();
        Check.True(File.Exists(writing), "keyingi o'tishlarda yangi .part (yozilayotgan) saqlanadi");
        Directory.Delete(root, true);
    }
}
