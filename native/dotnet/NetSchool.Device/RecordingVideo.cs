using System.Buffers.Binary;
using System.Globalization;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Kompyuterdagi nusxa: har dars va har imtihon (uzog'ida har kun) uchun BITTA yaxlit MP4, alohida papkalarda (egasi qarorlari, 2026-12-24 va 2026-12-25):
// `darslar\<sana>\<soat-daqiqa>_dars_<id>.mp4`, `imtihonlar\<sana>\<soat-daqiqa-soniya>_imtihon.mp4`. Hub qabul qilgan har bo'lakning
// namuna baytlari video oxiriga o'zgarishsiz qo'shiladi: qayta kodlanmaydi, sifat bir xil. Fayl har doim oddiy MP4 (`ftyp`, `mdat`, `moov`),
// yozuv davom etayotganda ham ochiladi.
// Tok uzilishi: yangi baytlar eski `moov` ustiga yoziladi, shuning uchun avval uning nusxasi `upload-tmp\<nom>.moov` ga qo'yiladi va video diskka
// tushgandan keyingina o'chiriladi. Nusxa turgan bo'lsa oldingi qo'shish yarim qolgan: video o'sha holatga qaytariladi, bo'lak qaytadan qo'shiladi.
internal static partial class RecordingVideo
{
    // `mdat` sarlavhasi 64 bitli: kunlik video 4 GiB dan oshishi mumkin.
    private const int MdatHeader = 16;

    // Sana bilan boshlangani — 0.9.14 gacha: papkasiz, imtihon kuniga bitta. Ular muddati (7 kun) tugaguncha joyida qoladi.
    [GeneratedRegex(@"^(\d{4}-\d\d-\d\d_)?((\d\d-\d\d-\d\d_)?imtihon|\d\d-\d\d_dars_[0-9a-f-]{36})(_\d+)?\.mp4$")]
    private static partial Regex Name();

    public static bool IsName(string name) => Name().IsMatch(name);

    // Arxivning o'zi va ichidagi papkalar; havolalarga kirilmaydi.
    public static List<string> Folders(string archiveDir) => !Directory.Exists(archiveDir) ? [] :
        [archiveDir, .. Directory.EnumerateDirectories(archiveDir, "*", new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = false, AttributesToSkip = FileAttributes.ReparsePoint })];

    // Tozalagich bo'sh sana papkasini aynan shu payt o'chirishi mumkin: qaytadan sanaladi.
    public static List<string> Files(string archiveDir, string pattern)
    {
        for (var retry = 0; ; retry++)
            try { return [.. Folders(archiveDir).SelectMany(d => Directory.EnumerateFiles(d, pattern))]; }
            catch (DirectoryNotFoundException) when (retry < 5) { }
    }

    // Arxivga nisbatan yo'l, kengaytmasiz (kompyuterning mahalliy vaqti). Darsning fayli bor bo'lsa o'sha davom etadi; imtihon nomi boshlangan
    // paytidan, shuning uchun o'chib yonganda ham o'zgarmaydi. Yarim tundan o'tgan imtihon har kuni yangi fayl (`00-00-00_imtihon`; egasi qarori,
    // 2026-12-25): bir haftalik yozuv bitta ulkan fayl bo'lib diskni to'ldirmasin. `exam` null (eski hub): kuniga bitta.
    public static string BaseName(string archiveDir, Guid? lesson, long? exam, long startedAt)
    {
        string At(long ms, string format) => DateTimeOffset.FromUnixTimeMilliseconds(ms).LocalDateTime.ToString(format, CultureInfo.InvariantCulture);
        // 0.9.14 papkasiz qoldirgan kunlik fayl: tok uzilib chala qolgan bo'lsa ham `.moov` nusxasidan tiklanib davom etadi.
        if (lesson == null && exam == null && $"{At(startedAt, "yyyy-MM-dd")}_imtihon" is var flat && File.Exists(Path.Combine(archiveDir, flat + ".mp4"))) return flat;
        if (lesson is not { } id)
            return exam is { } at && Math.Max(at, Midnight(startedAt)) is var from ? Path.Combine("imtihonlar", At(from, "yyyy-MM-dd"), At(from, "HH-mm-ss") + "_imtihon") : Path.Combine("imtihonlar", At(startedAt, "yyyy-MM-dd"), "imtihon");
        return Files(archiveDir, $"*_dars_{id}.mp4").Where(p => IsName(Path.GetFileName(p)))
                .Select(p => Path.ChangeExtension(Path.GetRelativePath(archiveDir, p), null)).Min(StringComparer.Ordinal)
            ?? Path.Combine("darslar", At(startedAt, "yyyy-MM-dd"), $"{At(startedAt, "HH-mm")}_dars_{id}");
    }

    private static long Midnight(long ms) => new DateTimeOffset(DateTimeOffset.FromUnixTimeMilliseconds(ms).LocalDateTime.Date).ToUnixTimeMilliseconds();

    // Bo'lakni shu nomli videoga qo'shadi. Tasvir formati boshqa bo'lsa (masalan, ekran o'lchami o'zgarib 720p/1080p almashdi) yoki video
    // buzuq bo'lsa keyingi raqamli fayl (`_2`, `_3`): bitta trekka ikki formatni qo'shsak video ochilmay qolardi.
    // InvalidDataException: bo'lakning o'zi yaroqsiz (hech narsa o'zgarmadi). IOException: disk yoki video band, keyin qayta uriniladi.
    public static string Append(string archiveDir, string tmpDir, string baseName, string segmentPath, long startedAt, long seq)
    {
        using var segment = new FileStream(segmentPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var piece = Mp4Track.Read(segment);
        Directory.CreateDirectory(tmpDir);
        for (var n = 1; ; n++)
        {
            var name = n == 1 ? baseName : $"{baseName}_{n}";
            var video = Path.Combine(archiveDir, name + ".mp4");
            var backup = Path.Combine(tmpDir, name.Replace(Path.DirectorySeparatorChar, '_') + ".moov");
            if (File.Exists(video))
            {
                if (TryExtend(video, backup, tmpDir, segment, piece, seq)) return video;
                continue;
            }
            // Saqlash muddati o'chirgan eski videoning nusxasi yangi videoga tegishli emas.
            File.Delete(backup);
            Directory.CreateDirectory(Path.GetDirectoryName(video)!);
            Atomic(tmpDir, video, file =>
            {
                file.Write(Mp4Track.Ftyp());
                file.Write(new byte[MdatHeader]);
                Extend(file, new Mp4Track { Stsd = piece.Stsd, Created = startedAt / 1000 }, file.Position, segment, piece, seq);
            });
            return video;
        }
    }

    private static bool TryExtend(string video, string backup, string tmpDir, FileStream segment, Mp4Track piece, long seq)
    {
        // Bufersiz: disk to'lganda yozilmay qolgan baytlar buferda turib, pastdagi qaytarishni ham yiqitmasin.
        using var file = new FileStream(video, FileMode.Open, FileAccess.ReadWrite, FileShare.Read, bufferSize: 0);
        Mp4Track track;
        try
        {
            if (File.Exists(backup))
            {
                track = Mp4Track.Parse(File.ReadAllBytes(backup));
                if (file.Length < track.DataEnd) return false;
                Seal(file, track);
                File.Delete(backup);
            }
            track = Mp4Track.Read(file);
        }
        catch (InvalidDataException)
        {
            return false;
        }
        if (!track.Stsd.AsSpan().SequenceEqual(piece.Stsd)) return false;
        // Bo'lak qo'shilgan, lekin o'chirilishga ulgurmagan (tok uzildi): ikkinchi marta qo'shilmaydi.
        if (track.LastSeq == seq) return true;
        Atomic(tmpDir, backup, copy => copy.Write(track.Moov()));
        // Nusxaning yangi nomi ham diskka tushsin: aks holda tok uzilganda eski `moov` ustiga yozilgan, nusxa esa hali `.part` bo'lib qolardi.
        using (var copy = new FileStream(backup, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) copy.Flush(true);
        try
        {
            Extend(file, track, track.DataEnd, segment, piece, seq);
        }
        catch (IOException)
        {
            // Disk to'ldi: eski indeks joyiga qaytadi (yangi joy kerak emas), video ochiladigan holda qoladi.
            Seal(file, Mp4Track.Parse(File.ReadAllBytes(backup)));
            throw;
        }
        File.Delete(backup);
        return true;
    }

    private static void Extend(FileStream file, Mp4Track track, long at, FileStream segment, Mp4Track piece, long seq)
    {
        file.Position = at;
        segment.Position = piece.DataStart;
        // Bo'lakda `mdat` oxirgi quti va uning hajmi ko'pi bilan 32 MiB.
        var bytes = new byte[piece.DataEnd - piece.DataStart];
        segment.ReadExactly(bytes);
        file.Write(bytes);
        var before = (uint)track.Sizes.Count;
        track.Sync.AddRange(piece.Sync.Select(s => s + before));
        track.Sizes.AddRange(piece.Sizes);
        track.Durations.AddRange(piece.Durations);
        track.Chunks.Add((at, (uint)piece.Sizes.Count));
        track.LastSeq = seq;
        Seal(file, track);
    }

    // `moov` ni namunalardan keyin yozadi, faylni shu yerda kesadi, `mdat` hajmini to'g'rilaydi va diskka tushiradi.
    private static void Seal(FileStream file, Mp4Track track)
    {
        file.Position = track.DataEnd;
        file.Write(track.Moov());
        file.SetLength(file.Position);
        Span<byte> header = stackalloc byte[MdatHeader];
        BinaryPrimitives.WriteUInt32BigEndian(header, 1);
        "mdat"u8.CopyTo(header[4..]);
        BinaryPrimitives.WriteInt64BigEndian(header[8..], MdatHeader + track.DataEnd - track.DataStart);
        file.Position = track.DataStart - MdatHeader;
        file.Write(header);
        file.Flush(true);
    }

    private static void Atomic(string tmpDir, string path, Action<FileStream> write)
    {
        var part = Path.Combine(tmpDir, $"{Guid.NewGuid():N}.part");
        try
        {
            using (var file = new FileStream(part, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                write(file);
                file.Flush(true);
            }
            RecordingSpool.Move(part, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(part); } catch (IOException) { }
            throw;
        }
    }
}
