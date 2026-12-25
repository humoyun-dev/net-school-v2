using System.Buffers.Binary;
using NetSchool.Device;

// Kompyuterdagi yaxlit video (`RecordingVideo`, `RecordingSpool.Join`): dars/kun uchun bitta MP4, namuna baytlari o'zgarmaydi, tok uzilishi videoni
// buzmaydi. Haqiqiy yozuv bilan kadrma-kadr solishtirish: `--join <papka>` va ffmpeg (ADR 0030).
internal static class VideoChecks
{
    // Kun chegarasiga tushmasin: mahalliy tushki payt.
    private static readonly long Noon = new DateTimeOffset(new DateTime(2026, 12, 23, 12, 0, 0, DateTimeKind.Local)).ToUnixTimeMilliseconds();

    private static byte[] Piece(int seed, int frames = 5, int width = 1920, int height = 1080)
    {
        var writer = new Mp4SegmentWriter(width, height);
        for (var i = 0; i < frames; i++)
        {
            byte[] slice = [(byte)(i == 0 ? 0x65 : 0x41), .. Enumerable.Range(0, 50 + seed + i).Select(b => (byte)((b * 7 + seed + i) | 1))];
            byte[] unit = i == 0 ? [0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0xDA, (byte)(width >> 8), 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, .. slice] : [0, 0, 0, 1, .. slice];
            writer.Add(unit, i * 500 + seed % 3);
        }
        return writer.Finish(frames * 500);
    }

    private static (Mp4Track Track, byte[] Samples) Open(string path)
    {
        using var file = File.OpenRead(path);
        var track = Mp4Track.Read(file);
        var samples = new byte[track.DataEnd - track.DataStart];
        file.Position = track.DataStart;
        file.ReadExactly(samples);
        return (track, samples);
    }

    private static byte[] Samples(params byte[][] pieces) => [.. pieces.SelectMany(p =>
    {
        var track = Mp4Track.Read(new MemoryStream(p));
        return p[(int)track.DataStart..(int)track.DataEnd];
    })];

    private static string[] Names(RecordingSpool spool) => [.. Directory.GetFiles(spool.ArchiveDir, "*", SearchOption.AllDirectories)
        .Select(p => Path.GetRelativePath(spool.ArchiveDir, p).Replace('\\', '/')).Order(StringComparer.Ordinal)];

    public static void Run()
    {
        OneFile();
        Separate();
        PowerLoss();
        Trouble();
        Large();
        Upkeep();
        Restarted();
    }

    // Soat orqaga surildi va xizmat qayta ishga tushdi: `seq` oldin berilganlardan (spool, arxiv, videoga ulangan) keyin davom etadi. Hub takroriy
    // `seq` ni eski bo'lak deb biladi va yangisi yo'qolardi.
    private static void Restarted()
    {
        var spool = SpoolChecks.NewSpool(out var root);
        RecordingSpool Again() => new(spool.SpoolDir, spool.ArchiveDir, Path.Combine(root, "upload-tmp"));
        var waiting = spool.Add(null, Noon, 2_500, Piece(1));
        Check.Eq(Again().Add(null, Noon, 2_000, Piece(2)).Seq, waiting.Seq + 1, "spool'dagi bo'lak raqami qayta berilmaydi");
        var joined = spool.Add(null, Noon + 60_000, 2_500, Piece(3));
        spool.Archive(joined.Key);
        Check.True(!File.Exists(Path.Combine(spool.ArchiveDir, joined.Key)), "bo'lak videoga ulandi");
        Check.Eq(Again().Add(null, Noon + 60_000, 2_500, Piece(4)).Seq, joined.Seq + 1, "videoga ulangan bo'lak raqami ham qayta berilmaydi");
        File.WriteAllText(Path.Combine(spool.ArchiveDir, "2026-12-22_imtihon.mp4"), "buzuq");
        File.WriteAllBytes(Path.Combine(spool.ArchiveDir, $"{Noon + 120_000}_{(Noon + 120_000) / 1000}_2500_none.mp4"), Piece(5));
        var next = Again();
        Check.Eq(next.Add(null, Noon + 1, 2_500, Piece(6)).Seq, (Noon + 120_000) / 1000 + 1, "arxivda ulanishni kutayotgan bo'lak ham hisobda; buzuq video to'smaydi");
        Check.Throws<InvalidDataException>(() => next.Add(null, (int.MaxValue + 1L) * 1000, 2_500, Piece(7)), "int32 dan katta seq rad etiladi");
        Check.True(next.Add(null, Noon + 2, 2_500, Piece(8)).Seq > 0, "bitta yaroqsiz vaqt keyingi bo'laklarni to'smaydi");
        Directory.Delete(root, true);
    }

    // Egasi qarori (2026-12-25): har dars va har imtihon alohida bitta fayl, alohida papkada.
    private static void Separate()
    {
        const long day = 86_400_000;
        var spool = SpoolChecks.NewSpool(out var root);
        RecordingSpool Again() => new(spool.SpoolDir, spool.ArchiveDir, Path.Combine(root, "upload-tmp"));
        var other = Guid.Parse("22222222-2222-4222-8222-222222222222");
        void Save(RecordingSpool s, Guid? lesson, long? exam, long at, int seed) => s.Archive(s.Add(lesson, at, 2_500, Piece(seed), exam).Key);
        Save(spool, Checks.Lesson, null, Noon, 1);
        Save(spool, null, Noon + 10_000, Noon + 10_000, 2);
        Save(spool, other, null, Noon + 3_600_000, 3);
        Save(spool, null, Noon + 7_200_000, Noon + 7_200_000, 4);
        // Kompyuter o'chib yondi: birinchi imtihon va (kun almashsa ham) birinchi dars o'z faylida davom etadi.
        Save(Again(), null, Noon + 10_000, Noon + 20_000, 5);
        Save(Again(), Checks.Lesson, null, Noon + day + 10_000, 6);
        // Ertasi kuni aynan shu soatda boshlangan imtihon: boshqa papka, boshqa fayl.
        Save(Again(), null, Noon + day + 10_000, Noon + day + 20_000, 7);
        Check.True(Names(spool).SequenceEqual([
            $"darslar/2026-12-23/12-00_dars_{Checks.Lesson}.mp4", $"darslar/2026-12-23/13-00_dars_{other}.mp4",
            "imtihonlar/2026-12-23/12-00-10_imtihon.mp4", "imtihonlar/2026-12-23/14-00-00_imtihon.mp4", "imtihonlar/2026-12-24/12-00-10_imtihon.mp4"]),
            "har dars va har imtihon alohida fayl, darslar va imtihonlar alohida papkada");
        Check.True(Open(Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/12-00-10_imtihon.mp4")).Samples.SequenceEqual(Samples(Piece(2), Piece(5)))
            && Open(Path.Combine(spool.ArchiveDir, $"darslar/2026-12-23/12-00_dars_{Checks.Lesson}.mp4")).Samples.SequenceEqual(Samples(Piece(1), Piece(6))),
            "o'chib yongandan keyin ham o'sha fayl davom etadi");
        // To'xtatilmagan imtihon yarim tundan keyin yangi faylda; yarim tundan sal keyin yoqilganining oldingi kunda boshlangan bo'lagi esa o'zida.
        const long midnight = 43_200_000;
        string Name(long exam, long at) => RecordingVideo.BaseName(spool.ArchiveDir, null, exam, at).Replace('\\', '/');
        Check.True(Name(Noon, Noon + midnight - 1) == "imtihonlar/2026-12-23/12-00-00_imtihon" && Name(Noon, Noon + midnight) == "imtihonlar/2026-12-24/00-00-00_imtihon"
            && Name(Noon, Noon + 5 * day) == "imtihonlar/2026-12-28/00-00-00_imtihon" && Name(Noon + midnight + 5_000, Noon + midnight - 5_000) == "imtihonlar/2026-12-24/00-00-05_imtihon",
            "uzoq imtihon har kuni alohida fayl");
        Check.Eq(Again().Add(null, Noon, 2_500, Piece(8)).Seq, (Noon + day) / 1000 + 21, "papkalardagi videolarning raqamlari ham hisobda");

        // 0.9.14 dan qolgan papkasiz dars videosi: yangilanishdan keyin ham bitta fayl.
        var old = Path.Combine(spool.ArchiveDir, $"2026-12-23_13-00_dars_{other}.mp4");
        File.Move(Path.Combine(spool.ArchiveDir, $"darslar/2026-12-23/13-00_dars_{other}.mp4"), old);
        Save(Again(), other, null, Noon + day + 60_000, 9);
        Check.True(Names(spool).Length == 5 && Open(old).Samples.SequenceEqual(Samples(Piece(3), Piece(9))), "eski joydagi dars videosi o'sha faylda davom etadi");

        // 0.9.14 imtihon videosiga bo'lak qo'shayotganda tok uzildi, keyin yangi versiya ishga tushdi: o'sha fayl tiklanadi va davom etadi.
        var flat = Path.Combine(spool.ArchiveDir, "2026-12-23_imtihon.mp4");
        Save(spool, null, null, Noon + 10_800_000, 1);
        File.Move(Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon.mp4"), flat);
        var whole = File.ReadAllBytes(flat);
        var index = Mp4Track.Read(new MemoryStream(whole)).Moov();
        File.WriteAllBytes(Path.Combine(root, "upload-tmp", "2026-12-23_imtihon.moov"), index);
        File.WriteAllBytes(flat, [.. whole[..^index.Length], .. new byte[index.Length + 50]]);
        Save(Again(), null, null, Noon + 10_860_000, 2);
        Check.True(Names(spool).Length == 6 && Open(flat).Samples.SequenceEqual(Samples(Piece(1), Piece(2))) && Directory.GetFiles(Path.Combine(root, "upload-tmp")).Length == 0,
            "0.9.14 dan chala qolgan imtihon videosi tiklanadi va o'sha faylda davom etadi");
        File.Delete(flat);

        // Hajm chegarasi hamma papkaga umumiy; eng yangi video qoladi (Windows'da siyrak emas).
        if (!OperatingSystem.IsWindows())
        {
            foreach (var name in Names(spool))
            {
                var path = Path.Combine(spool.ArchiveDir, name);
                var at = File.GetLastWriteTimeUtc(path);
                using (var file = File.OpenWrite(path)) file.SetLength(3L << 30);
                File.SetLastWriteTimeUtc(path, at);
            }
            new RecordingMaintenance(spool, () => Noon + day, null, free: () => 0).RunOnce();
            Check.True(Names(spool).SequenceEqual([Path.GetFileName(old)]), "disk to'la: papkalardagi eskilari ham o'chadi, eng yangisi qoladi");
        }
        Directory.Delete(root, true);
    }

    private static void OneFile()
    {
        var spool = SpoolChecks.NewSpool(out var root);
        byte[][] pieces = [Piece(1), Piece(2, 3), Piece(3, 3), Piece(4)];
        for (var i = 0; i < pieces.Length; i++)
        {
            spool.Archive(spool.Add(null, Noon + i * 60_000, 2_500, pieces[i]).Key);
            Check.True(Names(spool).SequenceEqual(["imtihonlar/2026-12-23/imtihon.mp4"]), $"imtihon kuni: {i + 1}-bo'lakdan keyin ham bitta video, bo'lak fayli yo'q");
        }
        var exam = Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon.mp4");
        var (track, samples) = Open(exam);
        Check.True(samples.SequenceEqual(Samples(pieces)), "namuna baytlari bo'laklarnikiga aynan teng (qayta kodlanmagan)");
        Check.True(track.Sync.SequenceEqual([1u, 6u, 9u, 12u]) && track.Durations.Count == 16, "tayanch kadrlar har bo'lak boshida, hamma kadr joyida");
        Check.Eq(track.Durations.Sum(d => (long)d), pieces.Sum(p => Mp4Track.Read(new MemoryStream(p)).Durations.Sum(d => (long)d)), "davomiylik bo'laklar yig'indisi");
        Check.True(track.Created == Noon / 1000 && track.LastSeq == (Noon + 180_000) / 1000, "boshlanish vaqti va oxirgi bo'lak raqami videoda");
        Check.Eq(File.GetLastWriteTimeUtc(exam), DateTimeOffset.FromUnixTimeMilliseconds(Noon + 182_500).UtcDateTime, "fayl vaqti: videoning oxirgi lahzasi");

        // Dars: alohida bitta video; imtihon videosiga aralashmaydi. Ertasi kun: yangi imtihon videosi.
        for (var i = 0; i < 3; i++) spool.Archive(spool.Add(Checks.Lesson, Noon + 200_000 + i * 10_000, 2_500, pieces[i]).Key);
        spool.Archive(spool.Add(null, Noon + 86_400_000, 2_500, pieces[0]).Key);
        Check.True(Names(spool).SequenceEqual(["darslar/2026-12-23/12-03_dars_" + Checks.Lesson + ".mp4", "imtihonlar/2026-12-23/imtihon.mp4", "imtihonlar/2026-12-24/imtihon.mp4"]), "har dars va har kun uchun bittadan video");
        Check.Eq(Directory.GetFiles(Path.Combine(root, "upload-tmp")).Length, 0, "upload-tmp da qoldiq yo'q");
        Directory.Delete(root, true);
    }

    // Qo'shish istalgan baytda uzilgan (tok o'chdi): keyingi ochilishda oldingi holatga qaytadi va bo'lak bir marta qo'shiladi.
    private static void PowerLoss()
    {
        byte[][] pieces = [Piece(1), Piece(2), Piece(3)];
        var spool = SpoolChecks.NewSpool(out var root);
        var video = Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon.mp4");
        var backup = Path.Combine(root, "upload-tmp", "imtihonlar_2026-12-23_imtihon.moov");
        for (var i = 0; i < 2; i++) spool.Archive(spool.Add(null, Noon + i * 60_000, 2_500, pieces[i]).Key);
        var before = File.ReadAllBytes(video);
        var last = spool.Add(null, Noon + 120_000, 2_500, pieces[2]);
        spool.Archive(last.Key);
        var after = File.ReadAllBytes(video);
        var moov = Mp4Track.Read(new MemoryStream(before)).Moov();
        var end = before.Length - moov.Length;
        Check.True(before.AsSpan(end).SequenceEqual(moov), "indeks qayta yozilganda bayt-bayt bir xil");

        void Recover(byte[] torn, bool withBackup, string message)
        {
            File.WriteAllBytes(video, torn);
            if (withBackup) File.WriteAllBytes(backup, moov);
            File.WriteAllBytes(Path.Combine(spool.ArchiveDir, last.Key), pieces[2]);
            if (spool.Join() != 0 || !File.ReadAllBytes(video).AsSpan().SequenceEqual(after) || File.Exists(backup) || Names(spool).Length != 1) Check.True(false, message);
        }
        for (var cut = end; cut <= after.Length; cut += 7)
        {
            // Yangi baytlarning bir qismi tushgan, qolgani eski `moov` yoki (fayl uzaygan, lekin yozilmagan) nol baytlar.
            Recover([.. after[..cut], .. before[Math.Min(cut, before.Length)..]], true, $"tok {cut}-baytda uzildi: eski dum bilan");
            Recover([.. after[..cut], .. new byte[after.Length - cut]], true, $"tok {cut}-baytda uzildi: nol dum bilan");
        }
        Recover(before, true, "nusxa qo'yildi, videoga hali yozilmagan");
        Recover(after, true, "video to'liq, nusxa o'chirilmagan");
        Recover(after, false, "video to'liq, faqat bo'lak o'chirilmagan: ikki marta qo'shilmaydi");
        Check.True(true, "istalgan joyda uzilgan qo'shish tiklanadi va natija uzilishsizniki bilan bayt-bayt bir xil");

        // Saqlash muddati videoni o'chirgan, nusxasi qolib ketgan: yangi videoga ishlatilmaydi.
        File.Delete(video);
        File.WriteAllBytes(backup, moov);
        spool.Archive(spool.Add(null, Noon + 180_000, 2_500, pieces[0]).Key);
        spool.Archive(spool.Add(null, Noon + 240_000, 2_500, pieces[1]).Key);
        Check.True(Open(video).Samples.SequenceEqual(Samples(pieces[0], pieces[1])), "o'chirilgan videoning eski nusxasi yangi videoni buzmaydi");
        Directory.Delete(root, true);
    }

    private static void Trouble()
    {
        var spool = SpoolChecks.NewSpool(out var root);
        var video = Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon.mp4");
        spool.Archive(spool.Add(null, Noon, 2_500, Piece(1)).Key);
        // Video band (kimdir ko'ryapti yoki antivirus): arxivlash xato bermaydi, bo'laklar kutadi, bo'shagach tartib bilan ulanadi.
        using (new FileStream(video, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            spool.Archive(spool.Add(null, Noon + 60_000, 2_500, Piece(2)).Key);
            spool.Archive(spool.Add(null, Noon + 120_000, 2_500, Piece(3)).Key);
            Check.Eq(Names(spool).Length, 3, "video band: bo'laklar yo'qolmaydi, yuklash navbati to'xtamaydi");
        }
        spool.Archive(spool.Add(null, Noon + 180_000, 2_500, Piece(4)).Key);
        Check.True(Names(spool).Length == 1 && Open(video).Samples.SequenceEqual(Samples(Piece(1), Piece(2), Piece(3), Piece(4))), "video bo'shadi: kutgan bo'laklar tartib bilan ulandi");

        // Bitta video band bo'lsa boshqa darsning videosi to'xtamaydi.
        using (new FileStream(video, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            spool.Archive(spool.Add(null, Noon + 190_000, 2_500, Piece(1)).Key);
            for (var i = 0; i < 3; i++) spool.Archive(spool.Add(Checks.Lesson, Noon + 191_000 + i * 1_000, 1_000, Piece(i)).Key);
            Check.True(Names(spool).Length == 3 && Open(Path.Combine(spool.ArchiveDir, $"darslar/2026-12-23/12-03_dars_{Checks.Lesson}.mp4")).Samples.SequenceEqual(Samples(Piece(0), Piece(1), Piece(2))),
                "band video faqat o'z bo'laklarini kuttiradi");
        }
        Check.Eq(spool.Join(), 0, "band video bo'shadi");
        File.Delete(Path.Combine(spool.ArchiveDir, $"darslar/2026-12-23/12-03_dars_{Checks.Lesson}.mp4"));

        // O'qib bo'lmaydigan bo'lak boshqalarni to'smaydi.
        spool.Archive(spool.Add(null, Noon + 200_000, 2_500, SpoolChecks.Mp4).Key);
        var cut = Piece(5);
        spool.Archive(spool.Add(null, Noon + 220_000, 2_500, cut.AsSpan(0, cut.Length - 9)).Key);
        spool.Archive(spool.Add(null, Noon + 240_000, 2_500, Piece(6)).Key);
        Check.True(spool.Join() == 2 && Names(spool).Length == 3 && Open(video).Samples.SequenceEqual(Samples(Piece(1), Piece(2), Piece(3), Piece(4), Piece(1), Piece(6))), "yaroqsiz bo'laklar joyida qoladi, keyingisi ulanadi");

        // Boshqa o'lcham: alohida fayl; avvalgi o'lcham qaytsa birinchi video davom etadi.
        spool.Archive(spool.Add(null, Noon + 300_000, 2_500, Piece(7, 5, 1280, 720)).Key);
        spool.Archive(spool.Add(null, Noon + 360_000, 2_500, Piece(8, 5, 1280, 720)).Key);
        spool.Archive(spool.Add(null, Noon + 420_000, 2_500, Piece(9)).Key);
        Check.True(Open(Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon_2.mp4")).Samples.SequenceEqual(Samples(Piece(7, 5, 1280, 720), Piece(8, 5, 1280, 720)))
            && Open(video).Samples.SequenceEqual(Samples(Piece(1), Piece(2), Piece(3), Piece(4), Piece(1), Piece(6), Piece(9))), "ekran formati o'zgarsa ikkinchi video, birinchisi buzilmaydi");

        // Buzilgan video (nusxasiz): tegilmaydi, yozuv keyingi raqamda davom etadi.
        File.WriteAllBytes(video, new byte[100]);
        spool.Archive(spool.Add(null, Noon + 480_000, 2_500, Piece(1)).Key);
        Check.True(new FileInfo(video).Length == 100 && Open(Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon_3.mp4")).Samples.SequenceEqual(Samples(Piece(1))), "buzuq video yozuvni to'xtatmaydi");
        Directory.Delete(root, true);
    }

    // 4 GiB dan katta video. Windows'da fayl siyrak emas (6 GB haqiqatan yoziladi), shuning uchun faqat Unix'da.
    private static void Large()
    {
        if (OperatingSystem.IsWindows()) return;
        var spool = SpoolChecks.NewSpool(out var root);
        var video = Path.Combine(spool.ArchiveDir, "imtihonlar/2026-12-23/imtihon.mp4");
        Directory.CreateDirectory(Path.GetDirectoryName(video)!);
        var piece = Piece(1);
        var ftyp = Mp4Track.Ftyp();
        var start = ftyp.Length + 16;
        const uint big = 3_000_000_000;
        var huge = new Mp4Track { Stsd = Mp4Track.Read(new MemoryStream(piece)).Stsd, Sizes = [big, big], Durations = [500, 500], Sync = [1, 2], Chunks = [(start, 1), (start + (long)big, 1)] };
        using (var file = File.Create(video))
        {
            var header = new byte[16];
            header[3] = 1;
            "mdat"u8.CopyTo(header.AsSpan(4));
            BinaryPrimitives.WriteInt64BigEndian(header.AsSpan(8), 16 + 2L * big);
            file.Write(ftyp);
            file.Write(header);
            file.Position = huge.DataEnd;
            file.Write(huge.Moov());
        }
        spool.Archive(spool.Add(null, Noon, 2_500, piece).Key);
        using (var file = File.OpenRead(video))
        {
            var track = Mp4Track.Read(file);
            var tail = new byte[track.DataEnd - huge.DataEnd];
            file.Position = huge.DataEnd;
            file.ReadExactly(tail);
            Check.True(track.Chunks[^1] == (start + 2L * big, 5u) && tail.SequenceEqual(Samples(piece)), "4 GiB dan katta video: 64 bitli o'rinlar bilan davom etadi");
        }
        Directory.Delete(root, true);
    }

    private static void Upkeep()
    {
        const long gib = 1L << 30;
        Check.True(RecordingRetention.Limit(500 * gib, 0) == 15 * gib && RecordingRetention.Limit(12 * gib, 6 * gib) == 8 * gib && RecordingRetention.Limit(0, 14 * gib) == 4 * gib
            && RecordingRetention.Limit(3 * gib, gib) == 2 * gib && RecordingRetention.Limit(3 * gib, gib, RecordingLimits.SpoolMinBytes) == gib, "chegara 15 GiB, disk to'lib borsa kamayadi, 2 GiB dan kam emas");

        // Eski versiyadan qolgan bo'laklar birinchi tozalashda birlashadi; muddat videoning oxirgi lahzasidan.
        var spool = SpoolChecks.NewSpool(out var root);
        Directory.CreateDirectory(spool.ArchiveDir);
        var sent = Path.Combine(spool.ArchiveDir, "katta.bin");
        using (var file = File.Create(sent)) file.SetLength(6 * gib);
        Check.True(RecordingRetention.SpoolLimit(spool, 8 * gib) == 4 * gib && RecordingRetention.SpoolLimit(spool, 0) == gib, "yuborilmagan bo'laklar yuborilgan arxivdan ustun: arxiv joyi ham hisoblanadi");
        File.Delete(sent);
        for (var i = 0; i < 3; i++) File.WriteAllBytes(Path.Combine(spool.ArchiveDir, $"{Noon + i * 60_000}_{Noon / 1000 + i * 60}_2500_none.mp4"), Piece(i));
        var now = Noon + 3 * 86_400_000L;
        var logs = new List<string>();
        var maintenance = new RecordingMaintenance(spool, () => now, logs.Add, free: () => 0);
        maintenance.RunOnce();
        Check.True(Names(spool).SequenceEqual(["imtihonlar/2026-12-23/imtihon.mp4"]) && logs.Count == 0, "0.9.10 dan qolgan bo'laklar bitta videoga birlashdi");
        now = Noon + 122_500 + 7 * 86_400_000L;
        maintenance.RunOnce();
        Check.Eq(Names(spool).Length, 1, "7 kun to'lmaguncha video qoladi");
        now++;
        maintenance.RunOnce();
        Check.True(Names(spool).Length == 0 && !Directory.Exists(Path.Combine(spool.ArchiveDir, "imtihonlar", "2026-12-23")), "7 kundan keyin video ham, bo'sh sana papkasi ham o'chadi");

        // Disk to'la, bugungi video chegaradan katta: eskisi o'chadi, bugungisi va unga ulanishni kutayotgan bo'lak qoladi (Windows'da siyrak emas).
        if (!OperatingSystem.IsWindows())
        {
            string[] today = [$"{now - 1_000}_{now / 1000}_500_none.mp4", "2026-12-30_imtihon.mp4"];
            foreach (var (name, at) in new[] { ("2026-12-29_imtihon.mp4", now - 86_400_000L), (today[1], now - 2_000) })
            {
                using (var file = File.Create(Path.Combine(spool.ArchiveDir, name))) file.SetLength(2 * gib + 1);
                File.SetLastWriteTimeUtc(Path.Combine(spool.ArchiveDir, name), DateTimeOffset.FromUnixTimeMilliseconds(at).UtcDateTime);
            }
            File.WriteAllBytes(Path.Combine(spool.ArchiveDir, today[0]), SpoolChecks.Mp4);
            maintenance.RunOnce();
            Check.True(Names(spool).SequenceEqual(today.Order(StringComparer.Ordinal)), "disk to'la: bugungi video hajm uchun o'chirilmaydi");
            now += 8 * 86_400_000L;
            maintenance.RunOnce();
            Check.Eq(Names(spool).Length, 0, "eng yangi video ham 7 kundan keyin o'chadi");
        }
        Directory.Delete(root, true);
    }

    // `--join <papka>`: haqiqiy bo'laklarni (`<startedAt>_<seq>_<durationMs>_<dars|none>.mp4`) birlashtiradi, natijani ffmpeg bilan solishtirish uchun.
    public static int Join(string dir) => new RecordingSpool(Path.Combine(dir, "spool"), dir, Path.Combine(dir, "upload-tmp")).Join();
}
