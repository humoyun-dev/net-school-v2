namespace NetSchool.Media.Windows;

// `Coded*`: makrobloklarga to'ldirilgan sirt; `Width`/`Height`: undan crop bilan ko'rinadigan qism (doim juft).
// `Reorders`: kadrlar ko'rsatish tartibida kelmasligi mumkin (B-kadr), dekoder ularni ushlab turishi kerak.
internal readonly record struct DecoderProfile(int Width, int Height, int CodedWidth, int CodedRows, int Idc, int Sps, int Pps,
    bool Reorders = false, bool FullRange = false, bool Bt601 = false);

internal static class DecoderHeaders
{
    private const int Baseline = 66, Main = 77, High = 100;

    // Bitstream MFT ga berilishidan oldin har bir SPS tekshiriladi: chegara kodlangan sirtga (1920x1088) qo'yiladi, shuning uchun crop
    // katta sirtni yashira olmaydi.
    internal static DecoderProfile Validate(ReadOnlySpan<byte> unit, DecoderProfile? active)
    {
        AnnexB.Picture picture;
        try { picture = AnnexB.Inspect(unit, false); }
        catch (InvalidDataException e) { throw new VideoStreamException("decoder_stream", e.Message, inner: e); }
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
                    DecoderProfile next;
                    try { next = ReadSps(ref bits); }
                    catch (VideoStreamException e) { throw new VideoStreamException("codec", UnsupportedSps, $"raw={Convert.ToHexString(nal[..Math.Min(nal.Length, 64)])}", e); }
                    if (profile is { } previous && (previous with { Pps = -1 }) != next) throw Invalid();
                    profile ??= next;
                    break;
                case 8:
                    if (!picture.Idr || nal.Length > 4096 || profile is not { } seq) throw Invalid();
                    int id = bits.Ue(255);
                    if (bits.Ue(31) != seq.Sps || (bits.Flag() && seq.Idc == Baseline)) throw Invalid(); // Baseline: CABAC yo'q.
                    bits.Flag();
                    bits.Ue(0); // Microsoft dekoderi FMO ni ochmaydi.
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
                        bool transform8x8 = bits.Flag(), scaling = bits.Flag();
                        if ((transform8x8 || scaling) && seq.Idc != High) throw Invalid();
                        if (scaling) SkipScalingLists(ref bits, transform8x8 ? 8 : 6);
                        bits.Ue(24);
                    }
                    bits.EndRbsp();
                    if (seq.Pps >= 0 && seq.Pps != id) throw Invalid();
                    profile = seq with { Pps = id };
                    break;
                case 1 or 5:
                    if (profile is not { } p) throw Invalid();
                    int mb = bits.Ue(p.CodedWidth / 16 * (p.CodedRows / 16) - 1);
                    int slice = bits.Ue(9) % 5; // P, B, I
                    if ((lastMb < 0 ? mb != 0 : mb <= lastMb) || slice > 2 || (slice == 1 && p.Idc == Baseline) ||
                        (picture.Idr && slice != 2) || bits.Ue(255) != p.Pps) throw Invalid();
                    lastMb = mb;
                    break;
            }
        }
        return profile ?? throw Invalid();
    }

    private static DecoderProfile ReadSps(ref Bits bits)
    {
        int idc = (int)bits.Read(8);
        if (idc is not (Baseline or Main or High) || (bits.Read(8) & 3) != 0 || bits.Read(8) is 0 or > 51) throw Invalid();
        int seq = bits.Ue(31);
        if (idc == High)
        {
            if (bits.Ue(3) != 1) throw Invalid(); // Faqat 4:2:0,
            bits.Ue(0); bits.Ue(0);               // 8 bit.
            if (bits.Flag()) throw Invalid();
            if (bits.Flag()) SkipScalingLists(ref bits, 8);
        }
        bits.Ue(12); // log2_max_frame_num_minus4
        int order = bits.Ue(2); // pic_order_cnt_type: 2 da ko'rsatish tartibi dekodlash tartibining o'zi.
        switch (order)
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
        int codedWidth = (bits.Ue(119) + 1) * 16;
        int codedRows = (bits.Ue(67) + 1) * 16;
        if (!bits.Flag()) throw Invalid(); // Faqat progressiv.
        bits.Flag();
        var result = new DecoderProfile(codedWidth, codedRows, codedWidth, codedRows, idc, seq, -1, Reorders: idc != Baseline && order != 2);
        if (bits.Flag())
        {
            // Kodlovchilar o'ng va pastni kesadi. Chap/yuqori crop'da MFT kadrni qayerdan boshlashi tekshirilmagan, shuning uchun rad etiladi.
            bits.Ue(0);
            int right = 2 * bits.Ue(codedWidth / 2 - 1);
            bits.Ue(0);
            int bottom = 2 * bits.Ue(codedRows / 2 - 1);
            result = result with { Width = codedWidth - right, Height = codedRows - bottom };
        }
        if (bits.Flag()) ReadVui(ref bits, ref result);
        bits.EndRbsp();
        return result;
    }

    // Matritsalar MFT ga kerak, bu yerda faqat uzunligi (keyingi maydonlar joyi) muhim.
    private static void SkipScalingLists(ref Bits bits, int count)
    {
        for (int list = 0; list < count; list++)
        {
            if (!bits.Flag()) continue;
            for (int i = 0, scale = 8; i < (list < 6 ? 16 : 64) && scale != 0; i++)
            {
                int code = bits.Ue(256);
                scale = (scale + ((code & 1) != 0 ? (code + 1) / 2 : -code / 2)) & 255;
            }
        }
    }

    private static void ReadVui(ref Bits bits, ref DecoderProfile profile)
    {
        if (bits.Flag() && bits.Read(8) == 255) bits.Read(32);
        if (bits.Flag()) bits.Flag();
        if (bits.Flag())
        {
            bits.Read(3);
            profile = profile with { FullRange = bits.Flag() };
            if (bits.Flag())
            {
                bits.Read(16);
                profile = profile with { Bt601 = bits.Read(8) is 5 or 6 }; // Qolgani (ko'rsatilmagan ham) BT.709 deb olinadi.
            }
        }
        if (bits.Flag()) { bits.Ue(5); bits.Ue(5); }
        if (bits.Flag())
        {
            // Kadr tezligi oqimda o'zgaruvchan: kadr kelishi bilan chiziladi, vaqt bazasi ishlatilmaydi.
            bits.Read(32); bits.Read(32); bits.Flag();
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
            for (int i = 0; i < 4; i++) bits.Ue(16);
            if (bits.Ue(16) == 0) profile = profile with { Reorders = false }; // max_num_reorder_frames
            bits.Ue(16);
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

    private const string UnsupportedSps = "SPS yaroqsiz yoki qo'llab-quvvatlanmaydi (4:2:0, 8 bit, progressiv, ko'pi bilan 1920x1088).";

    private static VideoStreamException Invalid() => new("decoder_stream", "H.264 AU sarlavhalari yaroqsiz yoki SPS ga mos emas.");
}
