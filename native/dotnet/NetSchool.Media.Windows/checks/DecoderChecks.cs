using NetSchool.Media.Windows;

internal static partial class Program
{
    // Sabab kodi xizmat jurnaliga boradi: faqat SPS rad etilishi `codec`, qolgani dekoder yoki oqim nosozligi.
    private static void Fails(string code, Action operation)
    {
        try { operation(); }
        catch (VideoStreamException e) when (e.Code == code && (code != "codec" || e.Details.StartsWith("raw=", StringComparison.Ordinal))) { passed++; return; }
        throw new InvalidDataException($"Kutilgan xato qaytmadi: {code}.");
    }

    private static void DecoderPortable()
    {
        // libx264 Baseline: FFmpeg color manbasi, bt709/tv, ikkita tayanch kadr. Faqat sarlavhalar olinadi.
        const string sd = "6742c01fdb014016ec05a810100a0000030002000003003c1e3065c0";
        const string hd = "6742c028db01e0089f97016a04040280000003008000001e078c1970";
        static byte[] Key(string sps, string pps = "68ca83cb20") =>
            [0, 0, 0, 1, .. Convert.FromHexString(sps), 0, 0, 1, .. Convert.FromHexString(pps),
             0, 0, 1, 0x65, 0x88, 0x84, 0x0a];
        // Brauzer oqimlari: Chromium 156 dan olingan sarlavhalar (WebRTC OpenH264, so'ng macOS VideoToolbox: Baseline, Main, High).
        foreach (var (sps, pps) in new[]
                 {
                     ("6742c0288c6806902279a59a80808083c2211a80", "68ce3c80"), ("27420028898a280d2044f34b35010d0107840212c0", "28ce3c80"),
                     ("274d0028898a280d2044f34b35010d0107840212c0", "28ee3c80"), ("27640028ac1314501a4089e6966a021a020f08042580", "28ee3cb0"),
                 })
        {
            var web = DecoderHeaders.Validate(Key(sps, pps), null);
            Check((web.Width, web.Height, web.CodedWidth, web.CodedRows) == (1670, 1080, 1680, 1088) && !web.Reorders);
        }
        // libx264: Main (B-kadr), High 8x8 (jvt matritsasi, BT.601), to'liq diapazon, HRD, 16 tayanch kadr, PPS dagi ochiq matritsalar.
        foreach (var (sps, pps, size, reorders, full, bt601) in new[]
                 {
                     ("674d4020eca02b030f378088000003000800000300f078c18cb0", "68ebe3cb20", (1366, 768), true, false, false),
                     ("67640028acb200c80e7f3e02d41818190000030001000003001e0f183248", "68ebc3cb3002c0", (1600, 900), false, false, true),
                     ("67640028acb200b40e7f3e02dc0808050000030001000003001e8f183248", "68ebc3cb22c0", (1440, 900), false, true, false),
                     ("6764001facb200800c360220000003002000000303dc90001e848003d09c8e500f183248", "68ebccb22c", (1024, 768), false, false, false),
                     ("67640020ac76110280f6c044000003000400000300783c60c61180", "68e8438f2c8b", (640, 480), true, false, false),
                     ("67640020acd94056061e6f0110000003001000000301e0f1831960",
                         "68ebe3cb3128e8ec21c462a284a226290dc9e2be4fc9fc9f93e4f3726490b0", (1366, 768), true, false, false),
                 })
        {
            var x264 = DecoderHeaders.Validate(Key(sps, pps), null);
            Check((x264.Width, x264.Height) == size && x264.Reorders == reorders && x264.FullRange == full && x264.Bt601 == bt601);
        }
        // Interlaced, 1936 ustun, 1920 satr, 4:2:2, 10 bit va chapdan kesilgan kadr rad etiladi.
        foreach (var (sps, pps) in new[]
                 {
                     ("67640020acd940500bbf2e0220000003002000000303c3e2c5b2c0", "68fba3cb22c0"),
                     ("6764002aacd940790226c044000003000400000300783c60c658", "68ebe3cb22c0"),
                     ("67640028acd9404403c797c044000003000400000300783c60c658", "68ebe3cb22c0"),
                     ("677a001fbcd9405005bb0110000003001000000301e0f1831960", "68ebe3cb22c0"),
                     ("676e001fa6cd9405005bb0110000030001000003001e0f183196", "68ebe3cb22c0"),
                     ("6742c0288c68069022745966a021a020f08846a0", "68ce3c80"),
                 })
            Fails("codec", () => DecoderHeaders.Validate(Key(sps, pps), null));
        // CABAC Baseline'da, 8x8 almashtirish Main'da bo'lmaydi.
        Fails("decoder_stream", () => DecoderHeaders.Validate(Key("27420028898a280d2044f34b35010d0107840212c0", "28ee3c80"), null));
        Fails("decoder_stream", () => DecoderHeaders.Validate(Key("274d0028898a280d2044f34b35010d0107840212c0", "28ee3cb0"), null));
        // Vaqt bazasi yo'q yoki o'lchamga bog'liq bo'lmagan tezlik: farqi yo'q.
        Check(DecoderHeaders.Validate(Key("6742c028da01e0089f95"), null).Height == 1080);
        Check(DecoderHeaders.Validate(Key("6742c028da014016e807f2c0"), null).Height == 720);
        Check(DecoderHeaders.Validate(Key("6742c028db01e0089f97016a04040280000003008000000f078c1970"), null).Height == 1080);
        // Crop bilan 2160 satrni 1080 deb ko'rsatish, 17 ta reference yoki 17 ta DPB sirtiga ruxsat yo'q.
        foreach (var invalid in new[] { "6742c028da01e0043fe00875", "6742c028d84805005b90", "6742c028da014016e807f094" })
            Fails("codec", () => DecoderHeaders.Validate(Key(invalid), null));
        var low = DecoderHeaders.Validate(Key(sd), null);
        var high = DecoderHeaders.Validate(Key(hd), low);
        Check(low.Width == 1280 && low.Height == 720 && low.CodedRows == 720);
        Check(high.Width == 1920 && high.Height == 1080 && high.CodedRows == 1088);
        byte[] delta = [0, 0, 1, 0x41, 0x9a, 0x38, 0x13, 0xe0];
        Check(DecoderHeaders.Validate(delta, high) == high);
        Fails("decoder_stream", () => DecoderHeaders.Validate(delta, null));
        // B kesimi faqat Main va High'da.
        byte[] bidirectional = [0, 0, 1, 0x01, 0xa8, 0x80];
        var main = DecoderHeaders.Validate(Key("674d4020eca02b030f378088000003000800000300f078c18cb0", "68ebe3cb20"), null);
        Check(DecoderHeaders.Validate(bidirectional, main) == main);
        Fails("decoder_stream", () => DecoderHeaders.Validate(bidirectional, high));
        Fails("decoder_stream", () => DecoderHeaders.Validate(Idr, high));
        Fails("decoder_stream", () => DecoderHeaders.Validate([.. Key(sd), .. delta], low));
        Fails("decoder_stream", () => DecoderHeaders.Validate(new byte[AnnexB.MaxUnit + 1], null));
        Fails("codec", () => DecoderHeaders.Validate(Key("6742c033d9403c0043ec05a810100a000003000200000300781e3064b0"), null));
        Fails("decoder_stream", () => DecoderHeaders.Validate(Key(sd, "68ca"), null));
        Fails("codec", () => DecoderHeaders.Validate(Key(sd.Replace("00000300", "00000304")), null));
        for (int length = 1; length < sd.Length / 2; length++)
        {
            string truncated = sd[..(length * 2)];
            Fails(length == 1 ? "decoder_stream" : "codec", () => DecoderHeaders.Validate(Key(truncated), null)); // Bir baytli NAL: Annex B xatosi.
        }

        const int pitch = 2048;
        var layout = Nv12Frame.Layout(high, (1920UL << 32) | 1088, pitch);
        Fails("decoder_layout", () => Nv12Frame.Layout(high, (3840UL << 32) | 1088, pitch));
        Fails("decoder_layout", () => Nv12Frame.Layout(high, (1920UL << 32) | 1090, pitch));
        Fails("decoder_layout", () => Nv12Frame.Layout(high, (1920UL << 32) | 1088, uint.MaxValue));
        Fails("decoder_layout", () => Nv12Frame.Layout(high, (1920UL << 32) | 1088, 1918));
        foreach (var (stride, rows) in new[] { (pitch, 1088), (1920, 1080), (pitch, 1080), (1920, 1088) })
        {
            var nv12 = new byte[stride * rows * 3 / 2];
            Array.Fill(nv12, (byte)16, 0, stride * rows);
            Array.Fill(nv12, (byte)128, stride * rows, nv12.Length - stride * rows);
            nv12[0] = 235;
            nv12[1079 * stride + 1919] = 63;
            int uv = stride * (rows + 539) + 1918;
            nv12[uv] = 102;
            nv12[uv + 1] = 240;
            var bgra = layout.ToBgra(nv12);
            Check(bgra.Length == 1920 * 1080 * 4);
            Check(bgra[..8].SequenceEqual((byte[])[255, 255, 255, 255, 0, 0, 0, 255]));
            Check(bgra[^4] <= 2 && bgra[^3] <= 2 && bgra[^2] >= 253 && bgra[^1] == 255);
            Fails("decoder_layout", () => layout.ToBgra(nv12.AsSpan(0, nv12.Length - 1)));
        }

        // Kenglik ham kesilgan (1680 → 1670): o'ng chekkadagi to'ldirgich ko'rinmaydi, satr qadami kodlangan yoki kattaroq bo'ladi.
        var narrow = DecoderHeaders.Validate(Key("6742c0288c6806902279a59a80808083c2211a80", "68ce3c80"), null);
        Fails("decoder_layout", () => Nv12Frame.Layout(narrow, (1696UL << 32) | 1088, 1696));
        // Oxirgi holat: MFT ko'rinadigan kenglikni (1670) satr qadami deb bersa ham, bufer kodlangan kenglikda (1680) keladi.
        foreach (var (size, declared, step) in new[]
                 {
                     ((1680UL << 32) | 1088, 1680, 1680), ((1680UL << 32) | 1088, 1792, 1792), ((1670UL << 32) | 1080, 1680, 1680), ((1670UL << 32) | 1080, 1670, 1680),
                 })
        {
            var cropped = Nv12Frame.Layout(narrow, size, (uint)declared);
            Check(cropped.BufferSize == step * 1088 * 3 / 2);
            var nv12 = new byte[cropped.BufferSize];
            Array.Fill(nv12, (byte)16, 0, step * 1088);
            Array.Fill(nv12, (byte)128, step * 1088, nv12.Length - step * 1088);
            for (int y = 0; y < 1088; y++) nv12[y * step + 1669] = 235;
            var bgra = cropped.ToBgra(nv12);
            Check(bgra.Length == 1670 * 1080 * 4 && bgra[^4..].SequenceEqual((byte[])[255, 255, 255, 255]) && bgra[^8..^4].SequenceEqual((byte[])[0, 0, 0, 255]));
        }

        // Sof qizil to'rt xil SPS rangida: BT.709/BT.601, cheklangan/to'liq diapazon.
        foreach (var (full, bt601, y, u, v) in new[] { (false, false, 63, 102, 240), (false, true, 81, 90, 240), (true, false, 54, 99, 255), (true, true, 76, 85, 255) })
        {
            var tiny = new DecoderProfile(2, 2, 16, 16, 100, 0, 0, false, full, bt601);
            var nv12 = new byte[16 * 16 * 3 / 2];
            Array.Fill(nv12, (byte)y, 0, 256);
            for (int i = 256; i < nv12.Length; i += 2) (nv12[i], nv12[i + 1]) = ((byte)u, (byte)v);
            var red = Nv12Frame.Layout(tiny, (16UL << 32) | 16, 16).ToBgra(nv12);
            Check(red.Length == 16 && red[0] <= 2 && red[1] <= 2 && red[2] >= 253);
        }
    }
}
