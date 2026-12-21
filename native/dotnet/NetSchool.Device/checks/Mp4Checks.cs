using System.Buffers.Binary;
using System.Text;
using NetSchool.Device;

// MP4 bo'lagi (progressive, moov oldinda): H.264 Annex B access unit'lardan. Mustaqil quti o'qiydigan sinov muxer yozgan jadvallarni
// (stsz, stts, stss, stco, avcC) qayta hisoblab tekshiradi. Haqiqiy dekoder bilan ijro fizik Windows qatorida.
internal static class Mp4Checks
{
    private static readonly byte[] Sps = [0x67, 0x42, 0xC0, 0x1F, 0xDA, 0x01, 0x40, 0x16, 0xE8, 0x40];
    private static readonly byte[] Pps = [0x68, 0xCE, 0x3C, 0x80];
    private static byte[] Idr(int size) => [0x65, 0x88, 0x84, .. Enumerable.Range(0, size).Select(i => (byte)(i * 7 + 1))];
    private static byte[] Slice(int size) => [0x41, 0x9A, .. Enumerable.Range(0, size).Select(i => (byte)(i * 3 + 2))];

    private static byte[] AnnexB(params byte[][] nals)
    {
        var all = new List<byte>();
        foreach (var nal in nals) { all.AddRange([0, 0, 0, 1]); all.AddRange(nal); }
        return [.. all];
    }

    private sealed record Box(string Type, int Offset, int Size, int Header)
    {
        public int Body => Offset + Header;
        public int End => Offset + Size;
    }

    private static List<Box> Boxes(byte[] data, int from, int to)
    {
        var list = new List<Box>();
        for (var at = from; at < to;)
        {
            var size = (int)BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(at));
            if (size < 8 || at + size > to) throw new InvalidDataException($"quti hajmi yaroqsiz @ {at}: {size}");
            list.Add(new Box(Encoding.ASCII.GetString(data, at + 4, 4), at, size, 8));
            at += size;
        }
        return list;
    }

    private static Box Find(byte[] data, Box parent, string type, int skip = 0) =>
        Boxes(data, parent.Body + skip, parent.End).Single(b => b.Type == type);

    // `--mp4-sample <fayl>`: tashqi (AVFoundation, `avmediainfo`) konteyner tekshiruvi uchun namunani diskka yozadi. Kadrlar sintetik
    // (dekodlanmaydi), konteyner haqiqiy: SPS, PPS, IDR va P kadrlar, 1280x720.
    public static void WriteSample(string path)
    {
        var writer = new Mp4SegmentWriter(1280, 720);
        writer.Add(AnnexB([0x09, 0x10], Sps, Pps, Idr(300)), 0);
        for (var i = 1; i < 6; i++) writer.Add(AnnexB(Slice(40 + i)), i * 500);
        File.WriteAllBytes(path, writer.Finish(3_000));
    }

    public static void Run()
    {
        var writer = new Mp4SegmentWriter(1280, 720);
        var idr = Idr(300);
        var p1 = Slice(40);
        var p2 = Slice(60);
        writer.Add(AnnexB([0x09, 0x10], Sps, Pps, idr), 1_000);
        writer.Add(AnnexB([0x09, 0x30], p1), 1_500);
        writer.Add(AnnexB(p2), 2_100);
        Check.Eq(writer.Samples, 3, "3 ta kadr qo'shildi");
        var mp4 = writer.Finish(2_600);

        var top = Boxes(mp4, 0, mp4.Length);
        Check.True(top.Select(b => b.Type).SequenceEqual(["ftyp", "moov", "mdat"]), "quti tartibi ftyp, moov, mdat (progressiv yuklash)");
        Check.True(SpoolChecksIsVideo(mp4), "RecordingSpool.IsVideo: ftyp bor");
        var ftyp = top[0];
        Check.Eq(Encoding.ASCII.GetString(mp4, ftyp.Body, 4), "isom", "ftyp asosiy brend isom");
        var moov = top[1];
        var mdat = top[2];

        var mvhd = Find(mp4, moov, "mvhd");
        Check.Eq(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(mvhd.Body + 12)), 1000u, "mvhd timescale 1000");
        Check.Eq(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(mvhd.Body + 16)), 1600u, "mvhd davomiylik = oxirgi vaqt - birinchi (1600 ms)");
        var trak = Find(mp4, moov, "trak");
        var tkhd = Find(mp4, trak, "tkhd");
        Check.True(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(tkhd.Body + 76)) == 1280u << 16 && BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(tkhd.Body + 80)) == 720u << 16, "tkhd o'lchami 1280x720");
        var mdia = Find(mp4, trak, "mdia");
        Check.Eq(Encoding.ASCII.GetString(mp4, Find(mp4, mdia, "hdlr").Body + 8, 4), "vide", "hdlr vide");
        var minf = Find(mp4, mdia, "minf");
        var stbl = Find(mp4, minf, "stbl");

        // stsd -> avc1 -> avcC: SPS/PPS birinchi IDR'dan.
        var stsd = Find(mp4, stbl, "stsd");
        var avc1 = Boxes(mp4, stsd.Body + 8, stsd.End).Single();
        Check.Eq(avc1.Type, "avc1", "namuna yozuvi avc1");
        Check.True(BinaryPrimitives.ReadUInt16BigEndian(mp4.AsSpan(avc1.Body + 24)) == 1280 && BinaryPrimitives.ReadUInt16BigEndian(mp4.AsSpan(avc1.Body + 26)) == 720, "avc1 o'lchami");
        var avcC = Boxes(mp4, avc1.Body + 78, avc1.End).Single(b => b.Type == "avcC");
        var c = mp4.AsSpan(avcC.Body, avcC.Size - 8);
        Check.True(c[0] == 1 && c[1] == Sps[1] && c[2] == Sps[2] && c[3] == Sps[3] && c[4] == 0xFF && c[5] == 0xE1, "avcC: versiya, profil/moslik/daraja SPS dan, 4 baytli uzunlik");
        var spsLen = BinaryPrimitives.ReadUInt16BigEndian(c[6..]);
        Check.True(spsLen == Sps.Length && c.Slice(8, spsLen).SequenceEqual(Sps) && c[8 + spsLen] == 1, "avcC: SPS o'zgarishsiz");
        var ppsLen = BinaryPrimitives.ReadUInt16BigEndian(c[(9 + spsLen)..]);
        Check.True(ppsLen == Pps.Length && c.Slice(11 + spsLen, ppsLen).SequenceEqual(Pps), "avcC: PPS o'zgarishsiz");

        // stts (davomiyliklar), stss (kalit kadr), stsz, stco.
        var stts = Find(mp4, stbl, "stts");
        var count = (int)BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stts.Body + 4));
        var durations = new List<uint>();
        for (var i = 0; i < count; i++)
        {
            var n = BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stts.Body + 8 + i * 8));
            var d = BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stts.Body + 12 + i * 8));
            durations.AddRange(Enumerable.Repeat(d, (int)n));
        }
        Check.True(durations.SequenceEqual([500u, 600u, 500u]), "stts: kadrlar orasidagi haqiqiy vaqt, oxirgisi endMs gacha");
        var stss = Find(mp4, stbl, "stss");
        Check.True(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stss.Body + 4)) == 1 && BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stss.Body + 8)) == 1, "stss: faqat birinchi (IDR) kalit kadr");
        var stsz = Find(mp4, stbl, "stsz");
        var sizes = Enumerable.Range(0, 3).Select(i => (int)BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stsz.Body + 12 + i * 4))).ToArray();
        // Namunada SPS/PPS/AUD yo'q (avcC da), faqat 4 baytli uzunlik + NAL.
        Check.True(sizes.SequenceEqual([4 + idr.Length, 4 + p1.Length, 4 + p2.Length]), "stsz: AUD/SPS/PPS namunadan chiqarilgan, NAL uzunlik prefiksli");
        var stco = Find(mp4, stbl, "stco");
        var chunk = (int)BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stco.Body + 8));
        Check.True(chunk == mdat.Body && sizes.Sum() == mdat.Size - 8, "stco birinchi namuna mdat boshiga, stsz yig'indisi mdat hajmiga teng");
        Check.True(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(chunk)) == (uint)idr.Length && mp4.AsSpan(chunk + 4, idr.Length).SequenceEqual(idr), "birinchi namuna: uzunlik + IDR baytlari");
        var stsc = Find(mp4, stbl, "stsc");
        Check.Eq(BinaryPrimitives.ReadUInt32BigEndian(mp4.AsSpan(stsc.Body + 12)), 3u, "bitta chunk, 3 namuna");

        // Yaroqsiz kirish.
        var empty = new Mp4SegmentWriter(1280, 720);
        Check.Throws<InvalidOperationException>(() => empty.Finish(1_000), "kadrsiz bo'lak yozilmaydi");
        var noParams = new Mp4SegmentWriter(1280, 720);
        Check.Throws<InvalidDataException>(() => noParams.Add(AnnexB(idr), 0), "birinchi kadrda SPS/PPS yo'q: rad");
        var noKey = new Mp4SegmentWriter(1280, 720);
        Check.Throws<InvalidDataException>(() => noKey.Add(AnnexB(Sps, Pps, p1), 0), "birinchi kadr IDR emas: rad");
        var garbage = new Mp4SegmentWriter(1280, 720);
        Check.Throws<InvalidDataException>(() => garbage.Add([1, 2, 3, 4, 5], 0), "Annex B emas: rad");
        var backwards = new Mp4SegmentWriter(1280, 720);
        backwards.Add(AnnexB(Sps, Pps, idr), 5_000);
        Check.Throws<InvalidDataException>(() => backwards.Add(AnnexB(p1), 5_000), "vaqt oldinga o'smasa rad etiladi");
        Check.True(writer.Bytes > 0 && backwards.Bytes > 0, "Bytes yig'ilgan namuna hajmini ko'rsatadi (aylantirish uchun)");
        // 3 baytli boshlanish kodi ham qabul qilinadi.
        var three = new Mp4SegmentWriter(1280, 720);
        three.Add([0, 0, 1, .. Sps, 0, 0, 1, .. Pps, 0, 0, 1, .. idr], 0);
        Check.Eq(three.Samples, 1, "3 baytli start kodi qabul qilinadi");
    }

    private static bool SpoolChecksIsVideo(byte[] bytes) => RecordingSpool.IsVideo(bytes);
}
