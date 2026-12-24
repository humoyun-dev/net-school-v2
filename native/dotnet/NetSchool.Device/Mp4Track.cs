using System.Buffers.Binary;
using System.Text;

namespace NetSchool.Device;

// Bitta H.264 trekli MP4 ning indeksi (`moov`). Ikki joyda ishlatiladi: bo'lak yozuvchisi (`Mp4SegmentWriter`) va kompyuterdagi yaxlit video
// (`RecordingVideo`). Namuna baytlari bu yerda yo'q, faqat o'lchami va joyi: videoni birlashtirish qayta kodlash emas, sifat o'zgarmaydi.
internal sealed class Mp4Track
{
    public const uint Timescale = 1000;
    // QuickTime davri (1904) va Unix davri orasidagi soniyalar.
    private const long Epoch1904 = 2_082_844_800;
    private const int MaxMoov = 64 * 1024 * 1024;

    // `stsd` qutisi butunligicha (avc1 + avcC): o'lcham, SPS va PPS. Bayt-bayt teng bo'lgan treklargina bitta videoga ulanadi.
    public required byte[] Stsd { get; init; }
    public List<uint> Durations { get; init; } = [];
    public List<uint> Sizes { get; init; } = [];
    // Tayanch (IDR) kadrlar raqami, 1 dan.
    public List<uint> Sync { get; init; } = [];
    public List<(long Offset, uint Samples)> Chunks { get; init; } = [];
    // Unix soniyalari, `mvhd` da saqlanadi (0: yozilmagan). `LastSeq`: oxirgi ulangan bo'lakning `seq` i (epoch soniyasi).
    public long Created { get; init; }
    public long LastSeq { get; set; }

    // Namuna baytlari uzluksiz joylashadi (`Read` tekshiradi).
    public long DataStart => Chunks[0].Offset;
    public long DataEnd => DataStart + Sizes.Sum(s => (long)s);

    public static byte[] Ftyp() => Box("ftyp", A("isom"), U32(512), A("isomiso2avc1mp41"));

    public byte[] Moov()
    {
        var total = (uint)Durations.Sum(d => (long)d);
        var (created, modified) = (U32(Time(Created)), U32(Time(LastSeq)));
        // avc1 dagi en va bo'y: stsd (16) + avc1 sarlavhasi (8) + 24.
        uint width = BinaryPrimitives.ReadUInt16BigEndian(Stsd.AsSpan(48)), height = BinaryPrimitives.ReadUInt16BigEndian(Stsd.AsSpan(50));
        var matrix = new byte[] { 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0 };
        var mvhd = Full("mvhd", 0, 0, created, modified, U32(Timescale), U32(total), U32(0x00010000), [1, 0], new byte[10], matrix, new byte[24], U32(2));
        var tkhd = Full("tkhd", 0, 3, created, modified, U32(1), U32(0), U32(total), new byte[8], new byte[8], matrix, U32(width << 16), U32(height << 16));
        var mdhd = Full("mdhd", 0, 0, created, modified, U32(Timescale), U32(total), [0x55, 0xC4, 0, 0]);
        var hdlr = Full("hdlr", 0, 0, U32(0), A("vide"), new byte[12], A("VideoHandler\0"));
        var vmhd = Full("vmhd", 0, 1, new byte[8]);
        var dinf = Box("dinf", Full("dref", 0, 0, U32(1), Full("url ", 0, 1)));

        // stts: bir xil davomiyliklar guruhlanadi; stsc: namunalar soni bir xil ketma-ket chunk'lar guruhlanadi.
        var stts = new List<uint>();
        foreach (var d in Durations)
            if (stts.Count > 0 && stts[^1] == d) stts[^2]++;
            else stts.AddRange([1, d]);
        var stsc = new List<uint>();
        for (var i = 0; i < Chunks.Count; i++)
            if (i == 0 || Chunks[i].Samples != Chunks[i - 1].Samples) stsc.AddRange([(uint)i + 1, Chunks[i].Samples, 1]);
        // 4 GiB dan katta videoda chunk o'rni 64 bitli (`co64`).
        var offsets = Chunks[^1].Offset <= uint.MaxValue
            ? Full("stco", 0, 0, U32((uint)Chunks.Count), U32([.. Chunks.Select(c => (uint)c.Offset)]))
            : Full("co64", 0, 0, U32((uint)Chunks.Count), U32([.. Chunks.SelectMany(c => new[] { (uint)(c.Offset >> 32), (uint)c.Offset })]));
        var stbl = Box("stbl", Stsd, Full("stts", 0, 0, U32((uint)stts.Count / 2), U32([.. stts])), Full("stss", 0, 0, U32((uint)Sync.Count), U32([.. Sync])),
            Full("stsz", 0, 0, U32(0), U32((uint)Sizes.Count), U32([.. Sizes])), Full("stsc", 0, 0, U32((uint)stsc.Count / 3), U32([.. stsc])), offsets);
        return Box("moov", mvhd, Box("trak", tkhd, Box("mdia", mdhd, hdlr, Box("minf", vmhd, dinf, stbl))));
    }

    // Shu modul yozgan MP4 (bo'lak yoki yaxlit video) indeksini o'qiydi va fayl butunligini tekshiradi: `mdat` aynan namunalarga teng, undan
    // keyin/oldin `moov`, ortiqcha yoki kam bayt yo'q. Boshqa har qanday fayl: InvalidDataException. Disk xatosi (IOException) o'zicha o'tadi.
    public static Mp4Track Read(Stream file)
    {
        byte[]? moov = null;
        (long Start, long End) mdat = default;
        var header = new byte[16];
        for (long at = 0; at < file.Length;)
        {
            if (file.Length - at < 8) throw Bad();
            file.Position = at;
            file.ReadExactly(header, 0, 8);
            var (head, size) = (8, (long)BinaryPrimitives.ReadUInt32BigEndian(header));
            if (size == 1)
            {
                if (file.Length - at < 16) throw Bad();
                file.ReadExactly(header, 8, 8);
                (head, size) = (16, BinaryPrimitives.ReadInt64BigEndian(header.AsSpan(8)));
            }
            if (size < head || size > file.Length - at) throw Bad();
            if (header.AsSpan(4, 4).SequenceEqual("mdat"u8))
            {
                if (mdat != default) throw Bad();
                mdat = (at + head, at + size);
            }
            else if (header.AsSpan(4, 4).SequenceEqual("moov"u8))
            {
                if (moov != null || size > MaxMoov) throw Bad();
                file.Position = at;
                file.ReadExactly(moov = new byte[size]);
            }
            at += size;
        }
        if (moov == null || mdat == default) throw Bad();
        var track = Parse(moov);
        if (track.DataStart != mdat.Start || track.DataEnd != mdat.End) throw Bad();
        return track;
    }

    public static Mp4Track Parse(byte[] moov)
    {
        try
        {
            var mvhd = Find(moov, "moov", "mvhd");
            var stbl = Find(moov, "moov", "trak", "mdia", "minf", "stbl").ToArray();
            var mdhd = Find(moov, "moov", "trak", "mdia", "mdhd");
            if (mvhd[8] != 0 || mdhd[8] != 0 || At(mdhd, 20) != Timescale) throw Bad();
            var stsd = Find(stbl, "stbl", "stsd").ToArray();
            if (At(stsd, 12) != 1 || !stsd.AsSpan(20, 4).SequenceEqual("avc1"u8) || stsd.Length < 102) throw Bad();

            var stsz = Words(Find(stbl, "stbl", "stsz"), 12);
            if (stsz[0] != 0 || stsz[1] == 0 || stsz[1] != stsz.Length - 2) throw Bad();
            var sizes = stsz[2..];
            var stts = Table(Find(stbl, "stbl", "stts"), 2);
            var durations = new List<uint>(sizes.Length);
            for (var i = 0; i < stts.Length; i += 2)
            {
                if (stts[i] > sizes.Length - durations.Count) throw Bad();
                durations.AddRange(Enumerable.Repeat(stts[i + 1], (int)stts[i]));
            }
            if (durations.Count != sizes.Length) throw Bad();

            var wide = Has(stbl, "co64");
            var places = Table(Find(stbl, "stbl", wide ? "co64" : "stco"), wide ? 2 : 1);
            long[] offsets = wide ? [.. places.Chunk(2).Select(p => ((long)p[0] << 32) | p[1])] : [.. places.Select(p => (long)p)];
            var stsc = Table(Find(stbl, "stbl", "stsc"), 3);
            var chunks = new List<(long Offset, uint Samples)>(offsets.Length);
            var run = 0;
            long sample = 0;
            for (var i = 0; i < offsets.Length; i++)
            {
                if (run + 3 < stsc.Length && stsc[run + 3] == i + 1) run += 3;
                // Namunalar uzluksiz: har chunk oldingisi tugagan joydan boshlanadi.
                if (i > 0 && offsets[i] != offsets[i - 1] + Bytes(sizes, sample - chunks[i - 1].Samples, sample)) throw Bad();
                chunks.Add((offsets[i], stsc[run + 1]));
                sample += stsc[run + 1];
            }
            if (sample != sizes.Length || stsc[0] != 1 || run + 3 != stsc.Length) throw Bad();
            var sync = Table(Find(stbl, "stbl", "stss"), 1);
            if (sync.Length == 0 || sync[0] != 1 || sync[^1] > sizes.Length) throw Bad();
            return new Mp4Track
            {
                Stsd = stsd, Sizes = [.. sizes], Durations = durations, Sync = [.. sync], Chunks = chunks,
                Created = Unix(At(mvhd, 12)), LastSeq = Unix(At(mvhd, 16)),
            };
        }
        catch (Exception e) when (e is ArgumentException or IndexOutOfRangeException or OverflowException)
        {
            // Buzuq quti o'lchami bo'lakdan (span) chiqib ketdi.
            throw Bad();
        }
    }

    private static long Bytes(uint[] sizes, long from, long to)
    {
        long sum = 0;
        for (var i = from; i < to; i++) sum += sizes[i];
        return sum;
    }

    private static InvalidDataException Bad() => new("MP4 indeksi yaroqsiz");

    private static uint Time(long unix) => unix == 0 ? 0 : (uint)(unix + Epoch1904);
    private static long Unix(uint time) => time == 0 ? 0 : time - Epoch1904;

    private static uint At(ReadOnlySpan<byte> data, int at) => BinaryPrimitives.ReadUInt32BigEndian(data[at..]);

    private static bool Has(byte[] parent, string type)
    {
        for (var at = 8; at < parent.Length; at += Size(parent, at))
            if (parent.AsSpan(at + 4, 4).SequenceEqual(A(type))) return true;
        return false;
    }

    private static int Size(ReadOnlySpan<byte> data, int at)
    {
        var size = At(data, at);
        if (size < 8 || size > data.Length - at) throw Bad();
        return (int)size;
    }

    // `path[0]` - `box` ning o'zi, qolgani ichma-ich; natija quti sarlavhasi bilan.
    private static ReadOnlySpan<byte> Find(ReadOnlySpan<byte> box, params string[] path)
    {
        foreach (var type in path[1..])
        {
            var at = 8;
            while (!box.Slice(at + 4, 4).SequenceEqual(A(type))) at += Size(box, at);
            box = box.Slice(at, Size(box, at));
        }
        return box;
    }

    private static uint[] Words(ReadOnlySpan<byte> box, int from)
    {
        var words = new uint[(box.Length - from) / 4];
        for (var i = 0; i < words.Length; i++) words[i] = At(box, from + i * 4);
        return words;
    }

    // `count` maydoni bo'lgan jadval (stts, stsc, stss, stco, co64): yozuvlar soni quti hajmiga aynan teng.
    private static uint[] Table(ReadOnlySpan<byte> box, int columns)
    {
        var words = Words(box, 16);
        return words.Length == At(box, 12) * (long)columns ? words : throw Bad();
    }

    public static byte[] U32(uint v) { var b = new byte[4]; BinaryPrimitives.WriteUInt32BigEndian(b, v); return b; }
    public static byte[] U16(int v) { var b = new byte[2]; BinaryPrimitives.WriteUInt16BigEndian(b, (ushort)v); return b; }
    public static byte[] A(string text) => Encoding.ASCII.GetBytes(text);

    private static byte[] U32(uint[] values)
    {
        var b = new byte[values.Length * 4];
        for (var i = 0; i < values.Length; i++) BinaryPrimitives.WriteUInt32BigEndian(b.AsSpan(i * 4), values[i]);
        return b;
    }

    public static byte[] Box(string type, params byte[][] parts)
    {
        var box = new byte[8 + parts.Sum(p => p.Length)];
        BinaryPrimitives.WriteUInt32BigEndian(box, (uint)box.Length);
        A(type).CopyTo(box, 4);
        var at = 8;
        foreach (var part in parts)
        {
            part.CopyTo(box, at);
            at += part.Length;
        }
        return box;
    }

    public static byte[] Full(string type, byte version, int flags, params byte[][] parts) =>
        Box(type, [[version, (byte)(flags >> 16), (byte)(flags >> 8), (byte)flags], .. parts]);
}
