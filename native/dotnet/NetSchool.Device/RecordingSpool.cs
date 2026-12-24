using System.Runtime.ExceptionServices;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Diskdagi bo'lak: `Seq` hubdagi (dars/qurilma/seq) kaliti, `LessonId` null bo'lsa darssiz (imtihon) bo'lak — declare `captureMode: exam`, lessonId yo'q.
public sealed record SpoolEntry(string Key, Guid? LessonId, long Seq, long StartedAt, long DurationMs, long Size);

// Spool porti: tugallangan fayllar ro'yxati (eng eskidan), oqim bilan o'qish, o'chirish, arxivlash. `Remove`/`Archive` yo'q kalitda xato bermaydi
// (evict bilan poyga). Kalit faqat fayl nomi.
public interface ISpoolStore
{
    IReadOnlyList<SpoolEntry> List();
    Stream OpenRead(string key);
    void Remove(string key);
    // Hub qabul qilgan bo'lakni kompyuterdagi 7 kunlik arxivga ko'chiradi va yaxlit videoga qo'shadi (egasi qarorlari, 2026-12-20 va 2026-12-24).
    void Archive(string key);
    long TotalBytes();
    // false: spool vaqtincha ajratilgan (ishonchsiz zanjir); `List()` bo'sh qaytadi, lekin bo'laklar yo'qolgani yo'q.
    bool Attached => true;
}

// Xizmatning yozuv spool'i (SYSTEM egaligidagi papka, ACL `RecordingDirs` da). Baytlar faqat shu fayllarda: DB, outbox, audit, log
// yoki xizmat JSON holatida emas. Nom `<startedAt>_<seq>_<durationMs>_<lessonId>.mp4` (eski Companion: `.webm`; imtihon:
// `exam-<boshlangan payt>`, eski hubda `none`).
// Yozuv avval `upload-tmp\*.part` ga (bir xil disk), keyin atomar rename: ro'yxat yarim yozilgan faylni ko'rmaydi.
public sealed partial class RecordingSpool(string spoolDir, string archiveDir, string tmpDir, Action? verify = null) : ISpoolStore
{
    private readonly Lock _gate = new(), _join = new();
    private long _lastSeq = -1;

    public string SpoolDir { get; } = spoolDir;
    public string ArchiveDir { get; } = archiveDir;

    [GeneratedRegex(@"^(\d{1,15})_(\d{1,10})_(\d{1,10})_([A-Za-z0-9_-]+)\.(mp4|webm)$")]
    internal static partial Regex SegmentName();

    // Nomdan maydonlar (hajm fayldan). Yaroqsiz nom: false.
    internal static bool TryParse(string name, out long startedAt, out long seq, out long durationMs, out Guid? lesson, out long? exam, out bool legacy)
    {
        (startedAt, seq, durationMs, lesson, exam, legacy) = (0, 0, 0, null, null, false);
        var m = SegmentName().Match(name);
        if (!m.Success || !long.TryParse(m.Groups[1].Value, out startedAt) || !long.TryParse(m.Groups[2].Value, out seq) || !long.TryParse(m.Groups[3].Value, out durationMs)) return false;
        lesson = Guid.TryParseExact(m.Groups[4].Value, "D", out var id) ? id : null;
        // 14 raqam: `DateTimeOffset` chegarasidan oshmaydi.
        exam = m.Groups[4].Value is ['e', 'x', 'a', 'm', '-', .. { Length: <= 14 } at] && long.TryParse(at, out var ms) && ms > 0 ? ms : null;
        legacy = m.Groups[5].Value == "webm";
        return true;
    }

    // MP4 (`ftyp` 4-baytda) yoki WebM/Matroska (EBML sarlavhasi). Yozuv bo'lagi bo'lmagan baytlar spool'ga va hubga o'tmaydi.
    public static bool IsVideo(ReadOnlySpan<byte> head) =>
        head.Length >= 12 && (head.Slice(4, 4).SequenceEqual("ftyp"u8) || (head[0] == 0x1A && head[1] == 0x45 && head[2] == 0xDF && head[3] == 0xA3));

    // `seq`: bo'lak boshlangan epoch soniyasi (qayta ishga tushganda ham o'sadi); bir soniyada ikkita bo'lak chiqsa yoki soat orqaga surilsa +1. Shuning uchun
    // imtihon (darssiz) bo'lak ham reboot'dan keyin yagona seq oladi: hub takroriy e'lonni idempotent (`onConflictDoNothing`) qabul qiladi.
    // shortcut: seq int32 (hub ustuni), 2038-yilgacha.
    // `lessonId` null: darssiz (imtihon) bo'lak, `exam` — imtihon boshlangan payt (nomda qoladi: o'chib yonsa ham o'sha faylga ulanadi).
    public SpoolEntry Add(Guid? lessonId, long startedAt, long durationMs, ReadOnlySpan<byte> bytes, long? exam = null)
    {
        Verify();
        if (bytes.Length is 0 or > RecordingLimits.MaxSegmentBytes) throw new InvalidDataException("bo'lak hajmi yaroqsiz");
        if (!IsVideo(bytes)) throw new InvalidDataException("bo'lak video konteyneri emas");
        if (startedAt <= 0 || startedAt > 999_999_999_999_999 || durationMs is <= 0 or > int.MaxValue) throw new InvalidDataException("bo'lak vaqti yaroqsiz");
        long seq;
        lock (_gate)
        {
            if (_lastSeq < 0) _lastSeq = StoredSeq();
            seq = Math.Max(startedAt / 1000, _lastSeq + 1);
            if (seq > int.MaxValue) throw new InvalidDataException("seq int32 dan oshdi");
            _lastSeq = seq;
        }
        var key = $"{startedAt}_{seq}_{durationMs}_{(lessonId is { } id ? id.ToString() : exam is { } at ? $"exam-{at}" : "none")}.mp4";
        Directory.CreateDirectory(SpoolDir);
        Directory.CreateDirectory(tmpDir);
        var part = Path.Combine(tmpDir, $"{Guid.NewGuid():N}.part");
        try
        {
            using (var file = new FileStream(part, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                file.Write(bytes);
                file.Flush(true);
            }
            Move(part, Path.Combine(SpoolDir, key));
        }
        catch
        {
            try { File.Delete(part); } catch (IOException) { }
            throw;
        }
        return new SpoolEntry(key, lessonId, seq, startedAt, durationMs, bytes.Length);
    }

    // Diskdagi eng katta `seq`: PC soati orqaga surilib xizmat qayta ishga tushsa ham oldin berilgan raqam takrorlanmaydi (hub takroriy `seq` ni
    // eski bo'lak deb biladi, yangisi yo'qolardi). Bo'lak spool -> arxiv -> video yo'lida ko'chadi, o'qish ham shu tartibda: hech biri o'tib ketmaydi.
    private long StoredSeq()
    {
        var last = 0L;
        var paths = Names().ToList();
        paths.AddRange(RecordingVideo.Files(ArchiveDir, "*.mp4"));
        foreach (var path in paths)
        {
            var name = Path.GetFileName(path);
            if (TryParse(name, out _, out var seq, out _, out _, out _, out _)) last = Math.Max(last, seq);
            else if (RecordingVideo.IsName(name))
                try
                {
                    using var video = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                    last = Math.Max(last, Mp4Track.Read(video).LastSeq);
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException) { }
        }
        return last;
    }

    // Windows: antivirus/indekslovchi faylni soniyalab ushlashi mumkin (rename EPERM/EBUSY): qisqa kutib qayta uriniladi.
    internal static void Move(string from, string to, bool overwrite = false)
    {
        for (var attempt = 0; ; attempt++)
        {
            try { File.Move(from, to, overwrite); return; }
            catch (Exception e) when (attempt < 5 && (e is UnauthorizedAccessException || (e is IOException && e is not FileNotFoundException and not DirectoryNotFoundException)))
            {
                if (!overwrite && File.Exists(to)) throw;
                Thread.Sleep(100 * (attempt + 1));
            }
        }
    }

    // Papka zanjiri hamon ishonchli ekanini tekshiradi (`RecordingDirs` portidan): ishonchsiz bo'lsa UnauthorizedAccessException. Yozishdan va
    // arxivlashdan oldin chaqiriladi, shuning uchun D: ildizi keyinchalik o'quvchiga ochilsa ham SYSTEM yo'l orqali boshqa joyga yozmaydi.
    public void Verify() => verify?.Invoke();

    // Qolib ketgan `upload-tmp\*.part` (yozish paytida jarayon o'ldi): `olderThan` dan eskisi o'chiriladi.
    // Ro'yxatni o'qib bo'lmasa istisno chaqiruvchiga (log) boradi; bitta fayl o'chmasa qolganlari baribir tozalanadi.
    public void CleanTemp(TimeSpan olderThan)
    {
        IEnumerable<string> parts;
        try { parts = Directory.EnumerateFiles(tmpDir, "*.part").ToList(); }
        catch (DirectoryNotFoundException) { return; }
        foreach (var part in parts)
            try
            {
                if (DateTime.UtcNow - File.GetLastWriteTimeUtc(part) >= olderThan) File.Delete(part);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public IReadOnlyList<SpoolEntry> List()
    {
        var entries = new List<SpoolEntry>();
        foreach (var path in Names())
        {
            var name = Path.GetFileName(path);
            var info = new FileInfo(path);
            var ok = TryParse(name, out var startedAt, out var seq, out var duration, out var lesson, out _, out _) && info.Exists && (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;
            // O'qib bo'lmaydigan (nom noto'g'ri yoki 0 bayt) fayl hech qachon yuborilmaydi: tozalanadi, navbatni to'smaydi.
            if (!ok || info.Length == 0)
            {
                if (info.Exists && (info.Attributes & FileAttributes.Directory) == 0 && !name.StartsWith('.')) Remove(name);
                continue;
            }
            entries.Add(new SpoolEntry(name, lesson, seq, startedAt, duration, info.Length));
        }
        return [.. entries.OrderBy(e => e.StartedAt).ThenBy(e => e.Seq)];
    }

    public Stream OpenRead(string key) => new FileStream(PathOf(key), FileMode.Open, FileAccess.Read, FileShare.Read);

    public void Remove(string key)
    {
        try { File.Delete(PathOf(key)); }
        catch (DirectoryNotFoundException) { }
    }

    public void Archive(string key)
    {
        Verify();
        Directory.CreateDirectory(ArchiveDir);
        try { Move(PathOf(key), Path.Combine(ArchiveDir, key), overwrite: true); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { } // evict bilan poyga: fayl allaqachon yo'q
        // Bo'lak arxivda, yuklash navbati to'xtamasin: video band bo'lsa (kimdir ko'ryapti) keyingi bo'lak yoki soatlik tozalash qayta ulaydi.
        try { Join(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // Arxivdagi bo'laklarni eng eskisidan boshlab dars/imtihon videosiga qo'shadi va o'chiradi (`RecordingVideo`). 0.9.10 va undan oldingi
    // versiyadan qolgan bo'laklar ham shu yerda birlashadi. Video band yoki disk xatosi bo'lsa faqat o'sha videoning qolgan bo'laklari kutadi (tartib buzilmasin),
    // boshqalari ulanadi; birinchi xato oxirida qaytariladi.
    // Qaytadi: o'qib bo'lmagani uchun bo'lakligicha qolgan fayllar soni (ular ham 7 kunda o'chadi).
    public int Join()
    {
        lock (_join)
        {
            Verify();
            var unreadable = 0;
            Exception? first = null;
            var stuck = new HashSet<string>();
            if (!Directory.Exists(ArchiveDir)) return 0;
            var pieces = new List<(string Path, long StartedAt, long Seq, long DurationMs, Guid? Lesson, long? Exam)>();
            foreach (var path in Directory.EnumerateFiles(ArchiveDir, "*.mp4"))
                if (TryParse(Path.GetFileName(path), out var startedAt, out var seq, out var duration, out var lesson, out var exam, out _)) pieces.Add((path, startedAt, seq, duration, lesson, exam));
            foreach (var piece in pieces.OrderBy(p => p.StartedAt).ThenBy(p => p.Seq))
            {
                var name = RecordingVideo.BaseName(ArchiveDir, piece.Lesson, piece.Exam, piece.StartedAt);
                // Darsning videosi hali yaratilmagan bo'lsa nomi bo'lak vaqtiga bog'liq: kalit darsning o'zi.
                var key = piece.Lesson?.ToString() ?? name;
                if (stuck.Contains(key)) continue;
                try
                {
                    var video = RecordingVideo.Append(ArchiveDir, tmpDir, name, piece.Path, piece.StartedAt, piece.Seq);
                    // Saqlash muddati shu vaqtdan sanaladi: videoning oxirgi lahzasi.
                    File.SetLastWriteTimeUtc(video, DateTimeOffset.FromUnixTimeMilliseconds(piece.StartedAt + piece.DurationMs).UtcDateTime);
                    File.Delete(piece.Path);
                }
                catch (InvalidDataException)
                {
                    unreadable++;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    first ??= e;
                    stuck.Add(key);
                }
            }
            if (first != null) ExceptionDispatchInfo.Capture(first).Throw();
            return unreadable;
        }
    }

    // Spool hajmi, yozilayotgan `.part` lar bilan (ular ham diskda joy egallaydi va chegaraga kiradi).
    public long TotalBytes() => Names().Concat(Parts()).Sum(p => { try { return new FileInfo(p).Length; } catch (IOException) { return 0; } });

    private IEnumerable<string> Parts()
    {
        try { return Directory.EnumerateFiles(tmpDir, "*.part").ToList(); }
        catch (DirectoryNotFoundException) { return []; }
    }

    // `.part` temp'lar va boshqa narsalar chiqarib tashlanadi.
    private IEnumerable<string> Names()
    {
        try
        {
            return Directory.EnumerateFiles(SpoolDir).Where(p => Path.GetFileName(p) is { } n && !n.StartsWith('.') && (n.EndsWith(".mp4", StringComparison.Ordinal) || n.EndsWith(".webm", StringComparison.Ordinal))).ToList();
        }
        catch (DirectoryNotFoundException)
        {
            return [];
        }
    }

    // Kalit faqat fayl nomi: yo'l ajratgichli kalit spool'dan chiqib ketmasin.
    private string PathOf(string key)
    {
        if (key != Path.GetFileName(key) || key.Contains('\\') || key.Contains('/') || key is "" or "." or "..") throw new ArgumentException("invalid spool key", nameof(key));
        return Path.Combine(SpoolDir, key);
    }
}
