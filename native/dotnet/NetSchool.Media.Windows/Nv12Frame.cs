namespace NetSchool.Media.Windows;

// `StorageWidth`/`StorageRows`: MFT e'lon qilgan kadr. U ko'rinadigan (1670x1080) yoki kodlangan (1680x1088) o'lchamni berishi mumkin.
internal readonly record struct Nv12Frame(DecoderProfile Profile, int StorageWidth, int StorageRows, int Stride)
{
    internal int Width => Profile.Width;
    internal int Height => Profile.Height;
    // MFT 1670x1080 ko'rsatsa ham, makrobloklar chegarasigacha (1680x1088) joy ajratamiz.
    internal int BufferSize => Math.Max(Stride, Profile.CodedWidth) * Profile.CodedRows * 3 / 2;

    internal static Nv12Frame Layout(DecoderProfile profile, ulong frameSize, uint stride)
    {
        uint width = (uint)(frameSize >> 32), rows = (uint)frameSize;
        if ((width != profile.Width && width != profile.CodedWidth) || (rows != profile.Height && rows != profile.CodedRows) ||
            stride < width || stride > 4096 || (stride & 1) != 0)
            throw new VideoStreamException("decoder_layout", "NV12 chiqish o'lchami yoki satr qadami yaroqsiz.");
        return new(profile, (int)width, (int)rows, (int)stride);
    }

    internal byte[] ToBgra(ReadOnlySpan<byte> input)
    {
        // IMFMediaBuffer.Lock zich nusxa ham berishi mumkin. UV tekisligi haqiqiy Y sirtidan keyin boshlanadi.
        // Satr qadami e'lon qilinmasa yoki uzunlikka mos kelmasa, kodlangan kenglik ham sinab ko'riladi.
        int stride = 0, rows = 0;
        foreach (int candidate in (ReadOnlySpan<int>)[Stride, StorageWidth, Profile.CodedWidth])
            if ((rows = PlaneRows(input.Length, stride = candidate)) != 0) break;
        if (rows == 0) throw new VideoStreamException("decoder_layout", "NV12 tekisliklarining uzunligi mos kelmadi.");

        // YUV → RGB, 8 bitli kasr: SPS dagi matritsa va diapazon bo'yicha.
        var (black, scale, bu, gu, gv, rv) = (Profile.FullRange, Profile.Bt601) switch
        {
            (false, false) => (16, 298, 541, 55, 136, 459),
            (false, true) => (16, 298, 516, 100, 208, 409),
            (true, false) => (0, 256, 475, 48, 120, 403),
            (true, true) => (0, 256, 454, 88, 183, 359),
        };
        var pixels = new byte[Width * Height * 4];
        for (int y = 0; y < Height; y++)
        {
            int uv = (rows + y / 2) * stride;
            int dest = y * Width * 4;
            for (int x = 0; x < Width; x += 2)
            {
                int u = input[uv++] - 128, v = input[uv++] - 128;
                for (int i = 0; i < 2; i++)
                {
                    int luma = scale * (input[y * stride + x + i] - black) + 128;
                    pixels[dest++] = Clamp((luma + bu * u) >> 8);
                    pixels[dest++] = Clamp((luma - gu * u - gv * v) >> 8);
                    pixels[dest++] = Clamp((luma + rv * v) >> 8);
                    pixels[dest++] = 255;
                }
            }
        }
        return pixels;
    }

    private int PlaneRows(int bytes, int stride)
    {
        if (bytes == stride * StorageRows * 3 / 2) return StorageRows;
        int coded = Profile.CodedRows;
        if (bytes == stride * coded * 3 / 2) return coded;
        return bytes == stride * Height * 3 / 2 ? Height : 0;
    }

    private static byte Clamp(int c) => (byte)Math.Clamp(c, 0, 255);
}
