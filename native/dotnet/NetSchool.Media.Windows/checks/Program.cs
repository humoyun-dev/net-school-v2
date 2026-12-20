using System.Runtime.Versioning;
using NetSchool.Media.Windows;

internal static class Program
{
    private static int passed;
    private static readonly byte[] Header = [0, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xce];
    private static readonly byte[] Idr = [0, 0, 1, 0x65, 0x88];
    private static readonly byte[] Delta = [0, 0, 0, 1, 0x41, 0x99];

    private static int Main(string[] args)
    {
        if (args.Length != 0 && args is not ["--portable"]) return 2;
        Portable();
        Console.WriteLine($"Platformadan mustaqil tekshiruvlar: {passed}.");
        if (args is ["--portable"]) return 0;
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("Media Foundation kodek sinovi Windows talab qiladi.");
            return 2;
        }

        return WindowsCheck();
    }

    [SupportedOSPlatform("windows")]
    private static int WindowsCheck()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try { WindowsProfile(1280, 720, 15); WindowsProfile(1920, 1080, 30); }
            catch (Exception ex) { failure = ex; }
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.MTA);
        thread.Start();
        if (!thread.Join(TimeSpan.FromSeconds(90)))
        {
            Console.Error.WriteLine("Windows kodek sinovi 90 soniyada tugamadi.");
            return 1;
        }
        if (failure != null) { Console.Error.WriteLine(failure); return 1; }
        return 0;
    }

    private static void Check(bool ok)
    {
        if (!ok) throw new InvalidDataException("Tekshiruv sharti bajarilmadi.");
        passed++;
    }

    private static void Reject<T>(Action operation) where T : Exception
    {
        try { operation(); }
        catch (T) { passed++; return; }
        throw new InvalidDataException($"Kutilgan xato qaytmadi: {typeof(T).Name}.");
    }

    private static void Portable()
    {
        BgraFrames.CheckProfile(1280, 720, 15);
        BgraFrames.CheckProfile(1920, 1080, 30);
        Reject<ArgumentOutOfRangeException>(() => BgraFrames.CheckProfile(1280, 720, 30));
        Reject<ArgumentOutOfRangeException>(() => BgraFrames.CheckProfile(int.MaxValue, 1, 15));
        Reject<ArgumentException>(() => BgraFrames.CheckLayout(1280, 720, 5119, int.MaxValue));
        Reject<ArgumentException>(() => BgraFrames.CheckLayout(1280, 720, int.MaxValue, int.MaxValue));
        Reject<ArgumentException>(() => BgraFrames.CheckLayout(1280, 720, 5120, 5120 * 720 - 1));
        BgraFrames.CheckLayout(1280, 720, 5120, 5120 * 720 + 4096);

        // Ikki qizil, ikkita ko'k piksel; alfa, qator to'ldirgichi va ijaraga olingan massiv dumi hisobga kirmaydi.
        byte[] bgra = [0, 0, 255, 0, 0, 0, 255, 255, 17, 18, 19, 20,
                       255, 0, 0, 255, 255, 0, 0, 0, 21, 22];
        byte[] nv12 = new byte[6];
        BgraFrames.ToNv12(bgra, 12, 2, 2, nv12);
        Check(nv12.AsSpan().SequenceEqual((ReadOnlySpan<byte>)[63, 63, 32, 32, 171, 179]));
        Array.Fill(bgra, (byte)255);
        BgraFrames.ToNv12(bgra, 12, 2, 2, nv12);
        Check(nv12.AsSpan().SequenceEqual((ReadOnlySpan<byte>)[235, 235, 235, 235, 128, 128]));

        byte[] full = [.. Header, .. Idr];
        byte[] aud = [0, 0, 0, 1, 9, 0xf0];
        static byte[] Unexpected() => throw new Exception("Ortiqcha sarlavha so'raldi.");
        Check(AnnexB.AccessUnit(full, Unexpected).SequenceEqual(full));
        Check(AnnexB.AccessUnit(Idr, () => Header).SequenceEqual(full));
        Check(AnnexB.AccessUnit([.. aud, .. Idr], () => Header).SequenceEqual((byte[])[.. aud, .. full]));
        var partial = AnnexB.AccessUnit([.. Header[..6], .. Idr], () => Header);
        Check(AnnexB.Inspect(partial, false).Parameters);
        Check(AnnexB.AccessUnit(Delta, Unexpected).SequenceEqual(Delta));
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(Header, Unexpected));
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(Idr, () => Delta));
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(Idr, () => Header[..6]));
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(Idr, () => new byte[AnnexB.MaxHeader + 1]));
        foreach (var bad in new byte[][] { [], [0, 0, 1], [0, 0, 0, 2, 0x65, 0x88],
            [0, 0, 1, 0xc1, 7], [0, 0, 1, 31, 8], [.. Delta, .. Idr], [.. Delta, .. aud] })
            Reject<InvalidDataException>(() => AnnexB.AccessUnit(bad, Unexpected));

        var big = new byte[AnnexB.MaxUnit];
        Idr.CopyTo(big, 0);
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(big, () => Header));
        Reject<InvalidDataException>(() => AnnexB.AccessUnit(new byte[AnnexB.MaxUnit + 1], Unexpected));
    }

    [SupportedOSPlatform("windows")]
    private static void WindowsProfile(int width, int height, int fps)
    {
        int stride = width * 4 + 16;
        int frames = fps * 2 + 1, units = 0, keys = 0;
        var pixels = new byte[stride * height + 123];
        using var encoder = new H264Encoder(width, height, fps);
        void Receive(byte[] unit)
        {
            var picture = AnnexB.Inspect(unit, false);
            Check(unit.Length <= AnnexB.MaxUnit && (units > 0 || picture.Idr));
            if (picture.Idr)
            {
                // Qabul tomonidagidek xom baytlarni kezib, har bir IDR kesimigacha SPS va PPS kelganini tekshiramiz.
                bool sps = false, pps = false, idr = false;
                for (int i = 0; i + 3 < unit.Length; i++)
                {
                    if (unit[i] != 0 || unit[i + 1] != 0 || unit[i + 2] != 1) continue;
                    switch (unit[i + 3] & 31)
                    {
                        case 7: sps = true; break;
                        case 8: pps |= sps; break;
                        case 5: Check(sps && pps); idr = true; break;
                    }
                }
                Check(idr);
                keys++;
            }
            units++;
        }
        Reject<ArgumentException>(() => encoder.Encode(pixels.AsSpan(0, 3), stride, Receive));
        for (int i = 0; i < frames; i++)
        {
            // Kulrang qatorlar va siljiydigan vertikal ustun: ekran yoki fayldan ma'lumot olinmaydi.
            for (int y = 0; y < height; y++)
            {
                var row = pixels.AsSpan(y * stride, width * 4);
                row.Fill((byte)(32 + (y / 32 % 2) * 96));
                row.Slice((i * 8 % (width - 32)) * 4, 32 * 4).Fill(230);
            }
            encoder.Encode(pixels, stride, Receive);
        }
        Check(units > 0);
        encoder.Drain(Receive);
        Check(units == frames && keys > 0 && keys < units);
        Reject<InvalidOperationException>(() => encoder.Encode(pixels, stride, Receive));
        encoder.Dispose();
        Reject<ObjectDisposedException>(() => encoder.Encode(pixels, stride, Receive));
        Console.WriteLine($"{width}×{height}/{fps}: {frames} kadr, {units} Annex B birligi, {keys} IDR.");
    }
}
