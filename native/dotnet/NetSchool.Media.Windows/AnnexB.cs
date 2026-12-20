namespace NetSchool.Media.Windows;

internal static class AnnexB
{
    internal const int MaxUnit = 2 << 20;
    internal const int MaxHeader = 64 << 10;
    internal readonly record struct Picture(bool Idr, bool Parameters, int AfterDelimiter);

    // MFVideoFormat_H264 bir namunada bitta rasm beradi. Go kanalida IDR oldidan SPS va PPS talab qilinadi.
    internal static byte[] AccessUnit(ReadOnlySpan<byte> sample, Func<byte[]> readHeader)
    {
        var picture = Inspect(sample, false);
        if (!picture.Idr || picture.Parameters) return sample.ToArray();

        var header = readHeader();
        Inspect(header, true);
        if (sample.Length > MaxUnit - header.Length) throw Invalid();
        var unit = new byte[header.Length + sample.Length];
        // AUD bo'lsa u birinchi NAL bo'lib qoladi.
        int at = picture.AfterDelimiter;
        sample[..at].CopyTo(unit);
        header.CopyTo(unit, at);
        sample[at..].CopyTo(unit.AsSpan(at + header.Length));
        return unit;
    }

    internal static Picture Inspect(ReadOnlySpan<byte> bytes, bool header)
    {
        if (bytes.IsEmpty || bytes.Length > (header ? MaxHeader : MaxUnit)) throw Invalid();
        bool sps = false, pps = false, idr = false, delta = false;
        int afterDelimiter = 0;
        int offset = 0;
        while (offset < bytes.Length)
        {
            var nal = ReadNal(bytes[offset..], out int consumed);
            int next = offset + consumed;
            switch (nal[0] & 31)
            {
                case 7 when !delta && !idr: sps = true; break;
                case 8 when !delta && !idr && (!header || sps): pps |= sps; break;
                case 5 when !header && !delta: idr = true; break;
                case 1 when !header && !idr: delta = true; break;
                case 9 when !header && offset == 0: afterDelimiter = next; break;
                case 6 or 12 when !header: break;
                default: throw Invalid();
            }
            offset = next;
        }
        if (header ? !sps || !pps : !idr && !delta) throw Invalid();
        return new Picture(idr, sps && pps, afterDelimiter);
    }

    internal static ReadOnlySpan<byte> ReadNal(ReadOnlySpan<byte> rest, out int consumed)
    {
        ReadOnlySpan<byte> start = [0, 0, 1];
        int prefix = rest.StartsWith(start) ? 3 : rest.StartsWith((ReadOnlySpan<byte>)[0, 0, 0, 1]) ? 4 : 0;
        if (prefix == 0) throw Invalid();
        var payload = rest[prefix..];
        int end = payload.IndexOf(start);
        if (end > 0 && payload[end - 1] == 0) end--; // Keyingi prefiks to'rt baytli.
        var nal = end < 0 ? payload : payload[..end];
        if (nal.Length < 2 || (nal[0] & 0x80) != 0) throw Invalid();
        consumed = prefix + nal.Length;
        return nal;
    }

    private static InvalidDataException Invalid() => new("H.264 Annex B birligi yoki parametrlar to'plami yaroqsiz.");
}
