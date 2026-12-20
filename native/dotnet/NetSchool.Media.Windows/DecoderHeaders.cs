namespace NetSchool.Media.Windows;

internal readonly record struct DecoderProfile(int Width, int Height, int Sps, int Pps)
{
    internal int Fps => Height == 720 ? 15 : 30;
    internal int CodedRows => (Height + 15) & ~15;
}

internal static class DecoderHeaders
{
    // Bitstream MFT ga berilishidan oldin har bir SPS tekshiriladi: crop katta kodlangan sirtni yashira olmaydi.
    internal static DecoderProfile Validate(ReadOnlySpan<byte> unit, DecoderProfile? active)
    {
        var picture = AnnexB.Inspect(unit, false);
        if (picture.Idr ? !picture.Parameters : active == null) throw Invalid();
        DecoderProfile? profile = picture.Idr ? null : active;
        int lastMb = -1, count = 0;
        while (!unit.IsEmpty)
        {
            var nal = AnnexB.ReadNal(unit, out int consumed);
            unit = unit[consumed..];
            if (++count > 4096) throw Invalid();
            var bits = new Bits(nal[1..]);
            int kind = nal[0] & 31;
            if ((kind is 5 or 7 or 8) && (nal[0] & 0x60) == 0) throw Invalid();
            switch (kind)
            {
                case 7:
                    if (!picture.Idr || nal.Length > 4096) throw Invalid();
                    var next = ReadSps(ref bits);
                    if (profile is { } previous && (previous with { Pps = -1 }) != next) throw Invalid();
                    profile ??= next;
                    break;
                case 8:
                    if (!picture.Idr || nal.Length > 4096 || profile is not { } seq) throw Invalid();
                    int id = bits.Ue(255);
                    if (bits.Ue(31) != seq.Sps || bits.Flag()) throw Invalid(); // Baseline: CAVLC.
                    bits.Flag();
                    bits.Ue(0); // B02 FMO ishlatmaydi.
                    bits.Ue(31); // num_ref_idx_l0_default_active_minus1
                    bits.Ue(31);
                    bits.Flag();
                    bits.Read(2);
                    bits.Ue(52);
                    bits.Ue(52);
                    bits.Ue(24);
                    bits.Read(3);
                    if (!bits.AtTrailingBits())
                    {
                        if (bits.Flag() || bits.Flag()) throw Invalid();
                        bits.Ue(24);
                    }
                    bits.EndRbsp();
                    if (seq.Pps >= 0 && seq.Pps != id) throw Invalid();
                    profile = seq with { Pps = id };
                    break;
                case 1 or 5:
                    if (profile is not { } p) throw Invalid();
                    int mb = bits.Ue(p.Width / 16 * (p.CodedRows / 16) - 1);
                    int slice = bits.Ue(9) % 5;
                    if ((lastMb < 0 ? mb != 0 : mb <= lastMb) || slice is not (0 or 2) ||
                        (picture.Idr && slice != 2) || bits.Ue(255) != p.Pps) throw Invalid();
                    lastMb = mb;
                    break;
            }
        }
        return profile ?? throw Invalid();
    }

    private static DecoderProfile ReadSps(ref Bits bits)
    {
        if (bits.Read(8) != 66 || (bits.Read(8) & 3) != 0 || bits.Read(8) is 0 or > 51) throw Invalid();
        int seq = bits.Ue(31);
        bits.Ue(12); // log2_max_frame_num_minus4
        switch (bits.Ue(2))
        {
            case 0: bits.Ue(12); break;
            case 1:
                bits.Flag();
                bits.Ue(int.MaxValue); // Imzoli Exp-Golomb qiymatlarining bu yerda faqat uzunligi kerak.
                bits.Ue(int.MaxValue);
                int cycle = bits.Ue(255);
                for (int i = 0; i < cycle; i++) bits.Ue(int.MaxValue);
                break;
        }
        bits.Ue(16); // max_num_ref_frames
        bits.Flag();
        int width = (bits.Ue(119) + 1) * 16;
        int codedRows = (bits.Ue(67) + 1) * 16;
        if (!bits.Flag()) throw Invalid(); // Faqat progressiv 4:2:0.
        bits.Flag();
        int height = codedRows;
        if (bits.Flag())
        {
            bits.Ue(0); bits.Ue(0); bits.Ue(0);
            height -= 2 * bits.Ue(4);
        }
        if ((width, codedRows, height) is not ((1280, 720, 720) or (1920, 1088, 1080))) throw Invalid();
        var result = new DecoderProfile(width, height, seq, -1);
        if (bits.Flag()) ReadVui(ref bits, result.Fps);
        bits.EndRbsp();
        return result;
    }

    private static void ReadVui(ref Bits bits, int fps)
    {
        if (bits.Flag() && bits.Read(8) == 255) bits.Read(32);
        if (bits.Flag()) bits.Flag();
        if (bits.Flag())
        {
            bits.Read(3);
            if (bits.Flag()) throw Invalid(); // To'liq diapazonli luma qabul qilinmaydi.
            if (bits.Flag())
            {
                bits.Read(16);
                if (bits.Read(8) is not (1 or 2)) throw Invalid(); // BT.709 yoki ko'rsatilmagan.
            }
        }
        if (bits.Flag()) { bits.Ue(5); bits.Ue(5); }
        if (bits.Flag())
        {
            uint tick = bits.Read(32), scale = bits.Read(32);
            if (tick == 0 || scale != 2UL * (uint)fps * tick) throw Invalid();
            bits.Flag();
        }
        bool nalHrd = bits.Flag();
        if (nalHrd) SkipHrd(ref bits);
        bool vclHrd = bits.Flag();
        if (vclHrd) SkipHrd(ref bits);
        if (nalHrd || vclHrd) bits.Flag();
        bits.Flag();
        if (bits.Flag())
        {
            bits.Flag();
            for (int i = 0; i < 6; i++) bits.Ue(16);
        }
    }

    private static void SkipHrd(ref Bits bits)
    {
        int count = bits.Ue(31) + 1;
        bits.Read(8);
        for (int i = 0; i < count; i++)
        {
            bits.Ue(int.MaxValue); bits.Ue(int.MaxValue); bits.Flag();
        }
        bits.Read(20);
    }

    private ref struct Bits(ReadOnlySpan<byte> ebsp)
    {
        private ReadOnlySpan<byte> data = ebsp;
        private int remaining, current, zeros;

        public bool Flag() => Read(1) != 0;

        public uint Read(int count)
        {
            uint result = 0;
            for (int i = 0; i < count; i++)
            {
                if (remaining == 0)
                {
                    if (data.IsEmpty) throw Invalid();
                    current = data[0];
                    data = data[1..];
                    if (zeros == 2)
                    {
                        if (current < 3) throw Invalid();
                        if (current == 3)
                        {
                            if (data.IsEmpty || data[0] > 3) throw Invalid();
                            current = data[0];
                            data = data[1..];
                            zeros = 0;
                        }
                    }
                    zeros = current == 0 ? zeros + 1 : 0;
                    remaining = 8;
                }
                result = (result << 1) | (uint)((current >> --remaining) & 1);
            }
            return result;
        }

        public int Ue(int limit)
        {
            int n = 0;
            while (!Flag()) if (++n > 30) throw Invalid();
            int value = (1 << n) - 1 + (int)Read(n);
            return value <= limit ? value : throw Invalid();
        }

        public bool AtTrailingBits()
        {
            var probe = this;
            return probe.Flag() && probe.Read(probe.remaining) == 0 && !probe.data.ContainsAnyExcept((byte)0);
        }

        public void EndRbsp()
        {
            if (!Flag() || Read(remaining) != 0 || data.ContainsAnyExcept((byte)0)) throw Invalid();
        }
    }

    private static InvalidDataException Invalid() => new("H.264 sarlavhasi B02 profiliga mos kelmadi.");
}
