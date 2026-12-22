using NetSchool.Device;

// Yozuv profili va qora (bo'sh) kadrni aniqlash.
internal static class FrameChecks
{
    public static void Run()
    {
        Check.Eq(RecordingProfile.Choose(1920, 1920), RecordingProfile.P1080, "maxWidth 1920 va ekran 1920: 1080p/30");
        Check.Eq(RecordingProfile.Choose(1920, 1366), RecordingProfile.P720, "ekran 1366 eni: 1080p ga kattalashtirilmaydi, 720p/15");
        Check.Eq(RecordingProfile.Choose(1280, 2560), RecordingProfile.P720, "maxWidth 1280: 720p/15");
        Check.Eq(RecordingProfile.Choose(320, 1920), RecordingProfile.P720, "kichik maxWidth ham 720p (kodlovchi eng kichik profili)");
        Check.Eq(RecordingProfile.P720.Fit(1280, 720), (0, 0, 1280, 720), "16:9 ekran quti bilan teng");
        Check.Eq(RecordingProfile.P720.Fit(2560, 1440), (0, 0, 1280, 720), "16:9 katta ekran kichraytiriladi");
        Check.Eq(RecordingProfile.P720.Fit(1920, 1200), (64, 0, 1152, 720), "16:10: 1152x720, chap-o'ngda qora hoshiya");
        Check.Eq(RecordingProfile.P720.Fit(1024, 768), (160, 0, 960, 720), "4:3: 960x720");
        Check.Eq(RecordingProfile.P1080.Fit(1366, 768), (0, 0, 1920, 1078), "1366x768 1080p qutisiga nisbat saqlanib (juft o'lcham)");
        Check.True(RecordingProfile.P720.Fit(1, 1) is { Width: >= 2, Height: >= 2 }, "1x1 ekran ham yaroqli o'lcham beradi");

        byte[] Frame(int width, int height, int bpp, Func<int, int, byte[]?> pixel, int pad = 0)
        {
            var stride = width * bpp + pad;
            var data = new byte[stride * height];
            for (var y = 0; y < height; y++)
                for (var x = 0; x < width; x++)
                    (pixel(x, y) ?? [0, 0, 0, 0]).AsSpan(0, bpp).CopyTo(data.AsSpan(y * stride + x * bpp));
            return data;
        }
        foreach (var bpp in new[] { 3, 4 })
        {
            var black = Frame(64, 48, bpp, (_, _) => null, pad: 8);
            Check.True(FramePixels.IsBlank(black, 64 * bpp + 8, 64, 48, bpp), $"qora kadr ({bpp} bayt/piksel) bo'sh");
            var dark = Frame(64, 48, bpp, (_, _) => [8, 8, 8, 255]);
            Check.True(FramePixels.IsBlank(dark, 64 * bpp, 64, 48, bpp), $"deyarli qora kadr (8) bo'sh ({bpp}); 4-bayt (alfa) hisobga olinmaydi");
            var notQuite = Frame(64, 48, bpp, (_, _) => [9, 0, 0, 0]);
            Check.True(!FramePixels.IsBlank(notQuite, 64 * bpp, 64, 48, bpp), $"chegaradan (8) yorug' kadr bo'sh emas ({bpp})");
            var grey = Frame(64, 48, bpp, (_, _) => [90, 90, 90, 255]);
            Check.True(!FramePixels.IsBlank(grey, 64 * bpp, 64, 48, bpp), $"bir xil, lekin qora bo'lmagan kadr haqiqiy kadr ({bpp})");
            var junk = Frame(64, 48, bpp, (_, _) => null, pad: 8);
            junk[64 * bpp + 3] = 77; // satr oxiridagi to'ldirgich piksel emas
            Check.True(FramePixels.IsBlank(junk, 64 * bpp + 8, 64, 48, bpp), $"qator oxiridagi to'ldirgich hisobga olinmaydi ({bpp})");
            foreach (var (x, y) in new[] { (0, 0), (63, 0), (0, 47), (63, 47), (31, 23) })
            {
                var one = Frame(64, 48, bpp, (px, py) => px == x && py == y ? [0, 0, 20, 255] : null);
                Check.True(!FramePixels.IsBlank(one, 64 * bpp, 64, 48, bpp), $"bitta yorug' piksel ({x},{y}) bor kadr ({bpp}) bo'sh emas");
            }
        }
        Check.Throws<ArgumentException>(() => FramePixels.IsBlank(new byte[10], 8, 2, 2, 4), "qisqa bufer rad etiladi");
    }
}
