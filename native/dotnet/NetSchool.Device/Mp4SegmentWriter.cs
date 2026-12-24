using System.Buffers.Binary;

namespace NetSchool.Device;

// H.264 Annex B access unit'lardan bitta MP4 bo'lagi (progressiv: ftyp, moov, mdat), faqat xotirada: kadrlar vaqtinchalik faylga yozilmaydi.
// `Add` har kadrni olingan vaqt (ms) bilan qabul qiladi; kadr davomiyligi keyingisigacha (oxirgisi `Finish(endMs)` gacha) hisoblanadi,
// shuning uchun kodlovchining nominal kadr tezligi (B02 profili 15/30) videoning haqiqiy tezligini buzmaydi. B-kadr yo'q (Baseline):
// ko'rsatish tartibi dekodlash tartibi. Birinchi kadr SPS, PPS va IDR bo'lishi shart (avcC shundan).
public sealed class Mp4SegmentWriter(int width, int height)
{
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
        var track = new Mp4Track
        {
            Stsd = Stsd(_sps, _pps),
            Durations = [.. _samples.Select((s, i) => (uint)Math.Max(1, (i + 1 < _samples.Count ? _samples[i + 1].At : endMs) - s.At))],
            Sizes = [.. _samples.Select(s => (uint)s.Size)],
            Sync = [.. Enumerable.Range(0, _samples.Count).Where(i => _samples[i].Sync).Select(i => (uint)i + 1)],
            Chunks = [(0, (uint)_samples.Count)],
        };
        var ftyp = Mp4Track.Ftyp();
        // moov hajmi chunk offset'siz ham aniq: offset 32-bit maydon, avval nol bilan yoziladi, so'ng to'g'rilanadi.
        track.Chunks[0] = (ftyp.Length + track.Moov().Length + 8, (uint)_samples.Count);
        var moov = track.Moov();

        using var file = new MemoryStream(ftyp.Length + moov.Length + 8 + (int)_mdat.Length);
        file.Write(ftyp);
        file.Write(moov);
        file.Write(Mp4Track.U32((uint)(8 + _mdat.Length)));
        file.Write("mdat"u8);
        _mdat.Position = 0;
        _mdat.CopyTo(file);
        return file.ToArray();
    }

    private byte[] Stsd(byte[] sps, byte[] pps)
    {
        var avcC = Mp4Track.Box("avcC", [1, sps[1], sps[2], sps[3], 0xFF, 0xE1], Mp4Track.U16(sps.Length), sps, [1], Mp4Track.U16(pps.Length), pps);
        var avc1 = Mp4Track.Box("avc1", new byte[6], Mp4Track.U16(1), new byte[16], Mp4Track.U16(width), Mp4Track.U16(height), Mp4Track.U32(0x00480000), Mp4Track.U32(0x00480000), Mp4Track.U32(0),
            Mp4Track.U16(1), new byte[32], Mp4Track.U16(0x0018), Mp4Track.U16(0xFFFF), avcC);
        return Mp4Track.Full("stsd", 0, 0, Mp4Track.U32(1), avc1);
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
}
