using System.Runtime.Versioning;
using NetSchool.Media.Windows;

internal static partial class Program
{
    [SupportedOSPlatform("windows")]
    private static void WindowsProfiles(bool hardwareOnly, CancellationToken token)
    {
        bool failed = false;
        EncoderPreference[] preferences = hardwareOnly
            ? [EncoderPreference.HardwareOnly]
            : [EncoderPreference.PreferHardware, EncoderPreference.SoftwareOnly];
        foreach (var preference in preferences)
        {
            var keys = new List<byte[]>();
            foreach (var (w, h, fps) in new[] { (1280, 720, 15), (1920, 1080, 30) })
            {
                token.ThrowIfCancellationRequested();
                try { keys.Add(WindowsProfile(w, h, fps, preference, token)); }
                catch (Exception ex) when (!token.IsCancellationRequested)
                {
                    Console.Error.WriteLine($"{preference}, {w}×{h}/{fps}: {ex}");
                    failed = true;
                }
            }
            if (keys.Count == 2)
            {
                using var decoder = new H264Decoder();
                var sizes = new List<(int, int)>();
                void Show(int w, int h, byte[] _) => sizes.Add((w, h));
                decoder.Decode(keys[0], Show);
                decoder.Decode(keys[1], Show);
                decoder.Drain(Show);
                Check(sizes.SequenceEqual([(1280, 720), (1920, 1080)]));
            }
        }
        if (failed) throw new InvalidDataException("Windows kodlovchi tekshiruvi bajarilmadi.");
    }

    [SupportedOSPlatform("windows")]
    private static byte[] WindowsProfile(int width, int height, int fps, EncoderPreference preference, CancellationToken token)
    {
        int stride = width * 4 + 16;
        int frames = fps * 2 + 1, units = 0, keys = 0;
        int requestAt = -1;
        bool sawDelta = false, requestAccepted = false, sawLaterDelta = false;
        int hardware = 0, software = 0;
        var pixels = new byte[stride * height + 123];
        Console.WriteLine($"{preference}, {width}×{height}/{fps}: kodlovchi ochilmoqda.");
        using var encoder = preference == EncoderPreference.PreferHardware
            ? new H264Encoder(width, height, fps, token)
            : new H264Encoder(width, height, fps, token, preference);
        Console.WriteLine($"Ochilgan kodlovchi: {Backend(encoder.IsHardwareAccelerated)}.");
        using var decoder = new H264Decoder();
        int decoded = 0;
        byte[]? previous = null, firstIdr = null, requestedIdr = null;
        void Show(int w, int h, byte[] bgra)
        {
            Check(w == width && h == height && bgra.Length == w * h * 4 && !ReferenceEquals(previous, bgra));
            CheckFrameIndex(w, bgra, decoded);
            int bar = (8 * w + decoded * 8 + 16) * 4;
            int blue = ((h - 4) * w + w - 16) * 4;
            Check(bgra[bar] > 170 && bgra[bar + 3] == 255);
            Check(bgra[blue] > 170 && bgra[blue + 2] < 70 && bgra[blue + 3] == 255);
            previous = bgra;
            decoded++;
        }
        void Receive(byte[] unit)
        {
            token.ThrowIfCancellationRequested();
            bool isHardware = encoder.IsHardwareAccelerated;
            var picture = AnnexB.Inspect(unit, false);
            if (isHardware)
            {
                Check(preference != EncoderPreference.SoftwareOnly && software == 0);
                hardware++;
            }
            else
            {
                Check(preference != EncoderPreference.HardwareOnly);
                if (software == 0 && hardware > 0) Check(picture.Idr && picture.Parameters);
                software++;
            }
            if (units == 0 || (!isHardware && software == 1 && hardware > 0))
                Console.WriteLine($"AU {units}: {Backend(isHardware)}.");
            Check(unit.Length <= AnnexB.MaxUnit && (units > 0 || picture.Idr));
            if (units == 0)
                Reject<InvalidOperationException>(() => encoder.TryRequestKeyFrame());
            if (!picture.Idr)
            {
                sawDelta = true;
                if (requestAt >= 0 && units > requestAt) sawLaterDelta = true;
            }
            // Baseline’da B kadrlar yo‘q. MFT chiqishni kechiktirsa ham AU tartibi kirish tartibiga mos.
            if (requestAccepted && units == requestAt && picture.Idr && picture.Parameters)
                requestedIdr = unit;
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
                firstIdr ??= unit;
                keys++;
            }
            decoder.Decode(unit, Show);
            units++;
        }
        Reject<ArgumentException>(() => encoder.Encode(pixels.AsSpan(0, 3), stride, Receive));
        Reject<InvalidOperationException>(() => Task.Run(encoder.TryRequestKeyFrame).GetAwaiter().GetResult());
        for (int i = 0; i < frames; i++)
        {
            token.ThrowIfCancellationRequested();
            // Kulrang qatorlar va siljiydigan vertikal ustun: ekran yoki fayldan ma'lumot olinmaydi.
            for (int y = 0; y < height; y++)
            {
                var row = pixels.AsSpan(y * stride, width * 4);
                if (y >= height - 16)
                    System.Runtime.InteropServices.MemoryMarshal.Cast<byte, uint>(row).Fill(0xff1030df);
                else
                    row.Fill((byte)(32 + (y / 32 % 2) * 96));
                row.Slice((i * 8 % (width - 32)) * 4, 32 * 4).Fill(230);
                if (y >= 48 && y < 80)
                    for (int bit = 0; bit < 6; bit++)
                        row.Slice(bit * 32 * 4, 32 * 4).Fill((byte)((i & (1 << bit)) == 0 ? 24 : 232));
            }
            if (requestAt < 0 && sawDelta)
            {
                requestAt = i;
                requestAccepted = encoder.TryRequestKeyFrame();
            }
            encoder.Encode(pixels, stride, Receive);
        }
        Check(units > 0 && decoded > 0);
        encoder.Drain(Receive);
        decoder.Drain(Show);
        Check(units == frames && keys > 0 && keys < units && decoded == frames);
        Check(requestAt > 0);
        Check(firstIdr != null);
        CheckIndependentIdr(firstIdr!, width, height, 0);
        Check(hardware + software == units);
        if (preference == EncoderPreference.HardwareOnly) Check(encoder.IsHardwareAccelerated);
        Reject<InvalidOperationException>(() => decoder.Decode(Delta, Show));
        decoder.Dispose();
        Reject<ObjectDisposedException>(() => decoder.Decode(Delta, Show));
        Reject<InvalidOperationException>(() => encoder.Encode(pixels, stride, Receive));
        Reject<InvalidOperationException>(() => encoder.TryRequestKeyFrame());
        encoder.Dispose();
        Reject<ObjectDisposedException>(() => encoder.TryRequestKeyFrame());
        Reject<ObjectDisposedException>(() => encoder.Encode(pixels, stride, Receive));
        Console.WriteLine($"{preference}, {width}×{height}/{fps}: {units} AU, apparat={hardware}, dasturiy={software}, " +
            $"{keys} IDR, {decoded} tartibli BGRA; dastlabki IDR alohida dekodlandi.");
        if (!requestAccepted)
        {
            Console.WriteLine($"Kadr {requestAt}: kodlovchi IDR so‘rovini rad etdi.");
            if (preference == EncoderPreference.HardwareOnly)
                throw new InvalidDataException("Apparat sinovida IDR so‘rovi bajarilishi shart.");
            return firstIdr!;
        }
        if (requestedIdr == null || !sawLaterDelta)
            throw new InvalidDataException($"Kadr {requestAt}: so‘ralgan IDR yoki undan keyingi P kadr kelmadi.");
        CheckIndependentIdr(requestedIdr, width, height, requestAt);
        Console.WriteLine($"So‘ralgan IDR {requestAt} alohida dekodlandi.");
        return firstIdr!;
    }

    private static string Backend(bool hardware) => hardware ? "apparat MFT" : "dasturiy MFT";

    // Har kadr tartib raqamini oltita oq/qora katakda saqlaydi. O‘xshash qo‘shni kadrlar ham ajratiladi.
    private static void CheckFrameIndex(int width, byte[] bgra, int expected)
    {
        int index = 0;
        for (int bit = 0; bit < 6; bit++)
        {
            int p = (64 * width + 32 * bit + 16) * 4;
            byte luma = bgra[p + 1];
            Check((luma < 64 || luma > 192) && bgra[p + 3] == 255);
            if (luma > 192) index |= 1 << bit;
        }
        if (index != expected)
            throw new InvalidDataException($"Kadr tartibi buzildi: {expected} kutilgan, {index} olindi.");
    }

    [SupportedOSPlatform("windows")]
    private static void CheckIndependentIdr(byte[] unit, int width, int height, int expected)
    {
        using var decoder = new H264Decoder();
        int count = 0;
        void Show(int w, int h, byte[] pixels)
        {
            Check(width == w && height == h && pixels.Length == w * h * 4);
            CheckFrameIndex(w, pixels, expected);
            count++;
        }
        decoder.Decode(unit, Show);
        decoder.Drain(Show);
        Check(count == 1);
    }
}
