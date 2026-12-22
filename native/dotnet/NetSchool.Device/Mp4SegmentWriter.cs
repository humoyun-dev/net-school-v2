using System.Buffers.Binary;
using System.Text;

namespace NetSchool.Device;

// H.264 Annex B access unit'lardan bitta MP4 bo'lagi (progressiv: ftyp, moov, mdat), faqat xotirada: kadrlar vaqtinchalik faylga yozilmaydi.
// `Add` har kadrni olingan vaqt (ms) bilan qabul qiladi; kadr davomiyligi keyingisigacha (oxirgisi `Finish(endMs)` gacha) hisoblanadi,
// shuning uchun kodlovchining nominal kadr tezligi (B02 profili 15/30) videoning haqiqiy tezligini buzmaydi. B-kadr yo'q (Baseline):
// ko'rsatish tartibi dekodlash tartibi. Birinchi kadr SPS, PPS va IDR bo'lishi shart (avcC shundan).
public sealed class Mp4SegmentWriter(int width, int height)
{
    private const int Timescale = 1000;
    private readonly MemoryStream _mdat = new();
    private readonly List<(long At, int Size, bool Sync)> _samples = [];
    private byte[]? _sps, _pps;

    public int Samples => _samples.Count;

    // Hozirgacha yig'ilgan namuna baytlari: UI shu bilan bo'lakni hub chegarasiga yetmasdan yopadi.
    public long Bytes => _mdat.Length;

    public void Add(ReadOnlySpan<byte> annexB, long atMs)
    {
        if (_samples.Count > 0 && atMs <= _samples[^1].At) throw new InvalidDataException("kadr vaqti oldinga o'smadi");
        var nals = Split(annexB);
        var sps = nals.FirstOrDefault(n => (n[0] & 31) == 7);
        var pps = nals.FirstOrDefault(n => (n[0] & 31) == 8);
        var sync = nals.Any(n => (n[0] & 31) == 5);
        if (_samples.Count == 0)
        {
            if (sps is not { Length: >= 4 } || pps is null || !sync) throw new InvalidDataException("birinchi kadr SPS, PPS va IDR bo'lishi kerak");
            (_sps, _pps) = (sps, pps);
        }
        var size = 0;
        Span<byte> prefix = stackalloc byte[4];
        foreach (var nal in nals)
        {
            // SPS/PPS avcC da, AUD kerak emas; qolgani (SEI, bo'laklar) 4 baytli uzunlik bilan.
            if ((nal[0] & 31) is 7 or 8 or 9) continue;
            BinaryPrimitives.WriteInt32BigEndian(prefix, nal.Length);
            _mdat.Write(prefix);
            _mdat.Write(nal);
            size += 4 + nal.Length;
        }
        if (size == 0) throw new InvalidDataException("kadrda rasm bo'lagi yo'q");
        _samples.Add((atMs, size, sync));
    }

    public byte[] Finish(long endMs)
    {
        if (_samples.Count == 0 || _sps is null || _pps is null) throw new InvalidOperationException("bo'lakda kadr yo'q");
        var durations = new uint[_samples.Count];
        for (var i = 0; i < durations.Length; i++)
            durations[i] = (uint)Math.Max(1, (i + 1 < durations.Length ? _samples[i + 1].At : endMs) - _samples[i].At);
        var total = (uint)durations.Sum(d => (long)d);

        var ftyp = Box("ftyp", A("isom"), U32(512), A("isomiso2avc1mp41"));
        // moov hajmi chunk offset'siz ham aniq: offset 32-bit maydon, avval nol bilan yoziladi, so'ng to'g'rilanadi.
        var moov = Moov(durations, total, 0, _sps, _pps);
        var offset = (uint)(ftyp.Length + moov.Length + 8);
        moov = Moov(durations, total, offset, _sps, _pps);

        using var file = new MemoryStream(ftyp.Length + moov.Length + 8 + (int)_mdat.Length);
        file.Write(ftyp);
        file.Write(moov);
        file.Write(U32((uint)(8 + _mdat.Length)));
        file.Write("mdat"u8);
        _mdat.Position = 0;
        _mdat.CopyTo(file);
        return file.ToArray();
    }

    private byte[] Moov(uint[] durations, uint total, uint chunkOffset, byte[] sps, byte[] pps)
    {
        var count = (uint)_samples.Count;
        var matrix = new byte[] { 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0 };
        var mvhd = Full("mvhd", 0, 0, U32(0), U32(0), U32(Timescale), U32(total), U32(0x00010000), [1, 0], new byte[10], matrix, new byte[24], U32(2));
        var tkhd = Full("tkhd", 0, 3, U32(0), U32(0), U32(1), U32(0), U32(total), new byte[8], new byte[8], matrix, U32((uint)width << 16), U32((uint)height << 16));
        var mdhd = Full("mdhd", 0, 0, U32(0), U32(0), U32(Timescale), U32(total), [0x55, 0xC4, 0, 0]);
        var hdlr = Full("hdlr", 0, 0, U32(0), A("vide"), new byte[12], A("VideoHandler\0"));
        var vmhd = Full("vmhd", 0, 1, new byte[8]);
        var dinf = Box("dinf", Full("dref", 0, 0, U32(1), Full("url ", 0, 1)));

        // stts: bir xil davomiyliklar guruhlanadi.
        var runs = new List<(uint N, uint D)>();
        foreach (var d in durations)
            if (runs.Count > 0 && runs[^1].D == d) runs[^1] = (runs[^1].N + 1, d);
            else runs.Add((1, d));
        var stts = Full("stts", 0, 0, U32((uint)runs.Count), runs.SelectMany(r => U32(r.N).Concat(U32(r.D))).ToArray());
        var sync = Enumerable.Range(0, (int)count).Where(i => _samples[i].Sync).Select(i => (uint)i + 1).ToArray();
        var stss = Full("stss", 0, 0, U32((uint)sync.Length), sync.SelectMany(U32).ToArray());
        var stsz = Full("stsz", 0, 0, U32(0), U32(count), _samples.SelectMany(s => U32((uint)s.Size)).ToArray());
        var stsc = Full("stsc", 0, 0, U32(1), U32(1), U32(count), U32(1));
        var stco = Full("stco", 0, 0, U32(1), U32(chunkOffset));

        var avcC = Box("avcC", [1, sps[1], sps[2], sps[3], 0xFF, 0xE1], U16(sps.Length), sps, [1], U16(pps.Length), pps);
        var avc1 = Box("avc1", new byte[6], U16(1), new byte[16], U16(width), U16(height), U32(0x00480000), U32(0x00480000), U32(0),
            U16(1), new byte[32], U16(0x0018), U16(0xFFFF), avcC);
        var stsd = Full("stsd", 0, 0, U32(1), avc1);

        var stbl = Box("stbl", stsd, stts, stss, stsz, stsc, stco);
        var minf = Box("minf", vmhd, dinf, stbl);
        var mdia = Box("mdia", mdhd, hdlr, minf);
        var trak = Box("trak", tkhd, mdia);
        return Box("moov", mvhd, trak);
    }

    // Annex B (3 va 4 baytli start kodlari) -> NAL'lar. Start kodsiz kirish yaroqsiz.
    internal static List<byte[]> Split(ReadOnlySpan<byte> data)
    {
        var nals = new List<byte[]>();
        var starts = new List<(int Code, int Payload)>();
        for (var i = 0; i + 2 < data.Length; i++)
        {
            if (data[i] != 0 || data[i + 1] != 0 || data[i + 2] != 1) continue;
            starts.Add((i > 0 && data[i - 1] == 0 ? i - 1 : i, i + 3));
            i += 2;
        }
        if (starts.Count == 0 || starts[0].Code != 0) throw new InvalidDataException("Annex B start kodi yo'q");
        for (var i = 0; i < starts.Count; i++)
        {
            var end = i + 1 < starts.Count ? starts[i + 1].Code : data.Length;
            var nal = data[starts[i].Payload..end];
            if (nal.IsEmpty || (nal[0] & 0x80) != 0) throw new InvalidDataException("NAL sarlavhasi yaroqsiz");
            nals.Add(nal.ToArray());
        }
        return nals;
    }

    private static byte[] U32(uint v) { var b = new byte[4]; BinaryPrimitives.WriteUInt32BigEndian(b, v); return b; }
    private static byte[] U16(int v) { var b = new byte[2]; BinaryPrimitives.WriteUInt16BigEndian(b, (ushort)v); return b; }

    private static byte[] A(string text) => Encoding.ASCII.GetBytes(text);

    private static byte[] Box(string type, params byte[][] parts)
    {
        var body = parts.SelectMany(p => p).ToArray();
        return [.. U32((uint)(8 + body.Length)), .. A(type), .. body];
    }

    private static byte[] Full(string type, byte version, int flags, params byte[][] parts) =>
        Box(type, [[version, (byte)(flags >> 16), (byte)(flags >> 8), (byte)flags], .. parts]);
}
