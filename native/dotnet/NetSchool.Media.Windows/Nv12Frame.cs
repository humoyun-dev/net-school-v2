namespace NetSchool.Media.Windows;

internal readonly record struct Nv12Frame(int Width, int Height, int StorageRows, int Stride)
{
    // MFT 1080 satr ko'rsatsa ham, makroblok balandligigacha joy ajratamiz.
    internal int BufferSize => Stride * ((Height + 15) & ~15) * 3 / 2;

    internal static Nv12Frame Layout(DecoderProfile profile, ulong frameSize, uint stride)
    {
        uint width = (uint)(frameSize >> 32), rows = (uint)frameSize;
        if (width != profile.Width || (rows != profile.Height && rows != profile.CodedRows) ||
            stride < width || stride > 4096 || (stride & 1) != 0)
            throw new InvalidDataException("NV12 chiqish o'lchami yoki satr qadami yaroqsiz.");
        return new(profile.Width, profile.Height, (int)rows, (int)stride);
    }

    internal byte[] ToBgra(ReadOnlySpan<byte> input)
    {
        // IMFMediaBuffer.Lock zich nusxa ham berishi mumkin. UV tekisligi haqiqiy Y sirtidan keyin boshlanadi.
        int stride = Stride;
        int rows = PlaneRows(input.Length, stride);
        if (rows == 0 && stride != Width)
        {
            stride = Width;
            rows = PlaneRows(input.Length, stride);
        }
        if (rows == 0) throw new InvalidDataException("NV12 tekisliklarining uzunligi mos kelmadi.");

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
                    int luma = 298 * (input[y * stride + x + i] - 16) + 128;
                    pixels[dest++] = Clamp((luma + 541 * u) >> 8);
                    pixels[dest++] = Clamp((luma - 55 * u - 136 * v) >> 8);
                    pixels[dest++] = Clamp((luma + 459 * v) >> 8);
                    pixels[dest++] = 255;
                }
            }
        }
        return pixels;
    }

    private int PlaneRows(int bytes, int stride)
    {
        if (bytes == stride * StorageRows * 3 / 2) return StorageRows;
        int coded = (Height + 15) & ~15;
        if (bytes == stride * coded * 3 / 2) return coded;
        return bytes == stride * Height * 3 / 2 ? Height : 0;
    }

    private static byte Clamp(int c) => (byte)Math.Clamp(c, 0, 255);
}
