using NetSchool.Media.Windows;

internal static partial class Program
{
    private static void DecoderPortable()
    {
        // libx264 Baseline: FFmpeg color manbasi, bt709/tv, ikkita tayanch kadr. Faqat sarlavhalar olinadi.
        const string sd = "6742c01fdb014016ec05a810100a0000030002000003003c1e3065c0";
        const string hd = "6742c028db01e0089f97016a04040280000003008000001e078c1970";
        static byte[] Key(string sps, string pps = "68ca83cb20") =>
            [0, 0, 0, 1, .. Convert.FromHexString(sps), 0, 0, 1, .. Convert.FromHexString(pps),
             0, 0, 1, 0x65, 0x88, 0x84, 0x0a];
        // Minimal SPS: vaqt bazasi yo'q bo'lsa profil kadr tezligini belgilaydi.
        Check(DecoderHeaders.Validate(Key("6742c028da01e0089f95"), null).Fps == 30);
        Check(DecoderHeaders.Validate(Key("6742c028da014016e807f2c0"), null).Fps == 15);
        // Crop bilan 2160 satrni 1080 deb ko'rsatish, 17 ta reference yoki 17 ta DPB sirtiga ruxsat yo'q.
        foreach (var invalid in new[] { "6742c028da01e0043fe00875", "6742c028d84805005b90", "6742c028da014016e807f094" })
            Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key(invalid), null));
        var low = DecoderHeaders.Validate(Key(sd), null);
        var high = DecoderHeaders.Validate(Key(hd), low);
        Check(low.Width == 1280 && low.Height == 720 && low.Fps == 15);
        Check(high.Width == 1920 && high.Height == 1080 && high.CodedRows == 1088 && high.Fps == 30);
        byte[] delta = [0, 0, 1, 0x41, 0x9a, 0x38, 0x13, 0xe0];
        Check(DecoderHeaders.Validate(delta, high) == high);
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(delta, null));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(Idr, high));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate([.. Key(sd), .. delta], low));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(new byte[AnnexB.MaxUnit + 1], null));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key("6742c033d9403c0043ec05a810100a000003000200000300781e3064b0"), null));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key("6742c028db01e0089f97016a04040280000003008000000f078c1970"), null));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key(sd, "68ca"), null));
        Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key(sd.Replace("00000300", "00000304")), null));
        for (int length = 1; length < sd.Length / 2; length++)
        {
            string truncated = sd[..(length * 2)];
            Reject<InvalidDataException>(() => DecoderHeaders.Validate(Key(truncated), null));
        }

        const int pitch = 2048;
        var layout = Nv12Frame.Layout(high, (1920UL << 32) | 1088, pitch);
        Reject<InvalidDataException>(() => Nv12Frame.Layout(high, (3840UL << 32) | 1088, pitch));
        Reject<InvalidDataException>(() => Nv12Frame.Layout(high, (1920UL << 32) | 1090, pitch));
        Reject<InvalidDataException>(() => Nv12Frame.Layout(high, (1920UL << 32) | 1088, uint.MaxValue));
        Reject<InvalidDataException>(() => Nv12Frame.Layout(high, (1920UL << 32) | 1088, 1918));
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
            Reject<InvalidDataException>(() => layout.ToBgra(nv12.AsSpan(0, nv12.Length - 1)));
        }
    }
}
