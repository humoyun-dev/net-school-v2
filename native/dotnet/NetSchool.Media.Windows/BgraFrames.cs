namespace NetSchool.Media.Windows;

internal static class BgraFrames
{
    internal static void CheckProfile(int width, int height, int fps)
    {
        if ((width, height, fps) is not ((1280, 720, 15) or (1920, 1080, 30)))
            throw new ArgumentOutOfRangeException(nameof(fps), "720p/15 yoki 1080p/30 profilini tanlang.");
    }

    internal static void CheckLayout(int width, int height, int stride, int length)
    {
        if (stride < width * 4 || stride > 16384 || length < (height - 1) * stride + width * 4)
            throw new ArgumentException("BGRA qator qadami yoki kadr uzunligi yaroqsiz.");
    }

    // Yuqoridan pastga BGRA → cheklangan diapazonli BT.709 NV12. Har 2×2 blok uchun bitta UV jufti.
    internal static void ToNv12(ReadOnlySpan<byte> bgra, int stride, int width, int height, Span<byte> nv12)
    {
        for (int y = 0; y < height; y += 2)
        {
            int uv = width * height + y / 2 * width;
            for (int x = 0; x < width; x += 2)
            {
                int red = 0, green = 0, blue = 0;
                for (int row = y; row < y + 2; row++)
                {
                    for (int col = x; col < x + 2; col++)
                    {
                        int i = row * stride + col * 4;
                        int b = bgra[i], g = bgra[i + 1], r = bgra[i + 2];
                        nv12[row * width + col] = (byte)(16 + ((47 * r + 157 * g + 16 * b + 128) >> 8));
                        red += r;
                        green += g;
                        blue += b;
                    }
                }
                nv12[uv++] = (byte)(128 + ((-26 * red - 86 * green + 112 * blue + 512) >> 10));
                nv12[uv++] = (byte)(128 + ((112 * red - 102 * green - 10 * blue + 512) >> 10));
            }
        }
    }
}
