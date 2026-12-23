using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.Json;
using NetSchool.Media.Windows;
using NetSchool.Student.Windows;

internal static class Program
{
    private static readonly byte[] Block = """{"x":1}"""u8.ToArray();
    private static readonly MediaGrant Grant = new(Guid.Parse("a0000000-0000-4000-8000-00000000000a"), "watch", "https://hub.school.lan:8443",
        "wss://hub.school.lan:8443", "pipe-token-123");

    private static async Task<int> Main(string[] args)
    {
        try
        {
            if (args is ["--unsupported"])
            {
                // Media.exe xonada H.264 emas trek ko'rganda (native/media README): kanal bo'sh yopiladi, chiqish kodi 3.
                await StudentWatchSession.ReadBlockAsync(Console.OpenStandardInput(), 16 << 10, default);
                return 3;
            }
            if (args is ["--oversize"])
            {
                await StudentWatchSession.ReadBlockAsync(Console.OpenStandardInput(), 16 << 10, default);
                // Kodlangan sirti 3840x2160 bo'lgan SPS, PPS va IDR sarlavhasi: MFT ga yetmasdan rad etiladi.
                Write(Console.OpenStandardOutput(), [0, 0, 1, .. Convert.FromHexString(OversizeSps), 0, 0, 1, 0x68, 0xca, 0x83, 0xcb, 0x20, 0, 0, 1, 0x65, 0x88, 0x84, 0x0a]);
                Console.OpenStandardInput().ReadByte();
                return 0;
            }
            await Run();
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex);
            return 1;
        }
    }

    private static async Task Run()
    {
        if (OperatingSystem.IsWindows())
        {
            switch (Path.GetFileName(Environment.ProcessPath))
            {
                case "NetSchool.Media.exe":
                    var hello = await StudentWatchSession.ReadBlockAsync(Console.OpenStandardInput(), 16 << 10, default);
                    // Ruxsat aynan quvurdan kelgan qiymatlar bilan, qat'iy maydonlar to'plami bilan keladi.
                    if (!hello.SequenceEqual(StudentWatchSession.Hello(Grant))) throw new InvalidDataException("Media.exe birinchi bloki kutilganga mos kelmadi.");
                    await Task.Factory.StartNew(SendVideo, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                    Console.OpenStandardInput().ReadByte();
                    return;
            }
        }

        var sent = StudentWatchSession.Hello(Grant);
        using (var json = JsonDocument.Parse(sent, new JsonDocumentOptions { AllowDuplicateProperties = false }))
        {
            var fields = json.RootElement.EnumerateObject().Select(p => p.Name).Order().ToArray();
            if (!fields.SequenceEqual(["fps", "origin", "role", "room", "token", "url"]))
                throw new InvalidDataException("Media.exe birinchi bloki maydonlari README bilan mos kelmadi: " + string.Join(',', fields));
            if (json.RootElement.GetProperty("room").GetString() != "a0000000-0000-4000-8000-00000000000a" || json.RootElement.GetProperty("role").GetString() != "watch")
                throw new InvalidDataException("Media.exe xona yoki rol noto'g'ri.");
        }
        using (var json = JsonDocument.Parse(StudentWatchSession.Hello(Grant with { Role = "publish" }, keyframeFeedback: true)))
            if (!json.RootElement.GetProperty("keyframeFeedback").GetBoolean()) throw new InvalidDataException("keyframeFeedback yuborilmadi.");
        using (var json = JsonDocument.Parse(StudentWatchSession.Hello(Grant with { ClockOffsetMs = 5_001 })))
            if (json.RootElement.GetProperty("clockOffsetMs").GetInt64() != 5_001) throw new InvalidDataException("clockOffsetMs yuborilmadi.");
        if (Grant.ToString().Contains("pipe-token")) throw new InvalidDataException("MediaGrant.ToString tokenni chiqardi.");
        await Reject<InvalidDataException>(() => Task.Run(() => StudentWatchSession.Hello(Grant with { Token = new string('x', 17_000) })));
        if (OperatingSystem.IsWindows()) await RejectPublish();
        foreach (byte[] bytes in new byte[][] { [0, 0, 0, 0], [255, 255, 255, 255], [0, 0, 0, 32] })
            await Reject<InvalidDataException>(() => StudentWatchSession.ReadBlockAsync(new MemoryStream(bytes), 16, default));
        await Reject<EndOfStreamException>(() => StudentWatchSession.ReadBlockAsync(new MemoryStream([0,0,0,4,1,2]), 16, default));
        using var fragments = new MemoryStream();
        Write(fragments, Block);
        fragments.Position = 0;
        if (!(await StudentWatchSession.ReadBlockAsync(fragments, Block.Length, default)).SequenceEqual(Block))
            throw new InvalidDataException("Kanal bloki o‘qilmadi.");
        Console.WriteLine("Tomosha ruxsati va kanal chegaralari tekshirildi.");
        if (!OperatingSystem.IsWindows()) return;
        await WindowsPipe();
        await RejectCodec();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RejectCodec()
    {
        foreach (var (mode, expected) in new[] { ("--unsupported", "exit=3"), ("--oversize", "in=1 held=0 raw=" + OversizeSps) })
        {
            var note = "";
            try
            {
                await StudentWatchSession.RunAsync(Grant, (_, _, _) => { }, default, () =>
                    Process.Start(new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "WatchPipeCheck.exe"), [mode])
                    {
                        UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true,
                    })!, value => note = value);
            }
            catch (VideoStreamException e) when (e.Code == "codec" && note == expected) { continue; }
            throw new InvalidDataException($"{mode}: `codec` va {expected} kutilgan, olingan {note}.");
        }
        Console.WriteLine("H.264 emas trek va katta SPS `codec` sababi va raqamlari bilan qaytdi.");
    }

    // Tomosha oynasi `publish` ruxsati bilan media jarayonini ishga tushirmaydi.
    [SupportedOSPlatform("windows")]
    private static Task RejectPublish() =>
        Reject<InvalidDataException>(() => StudentWatchSession.RunAsync(Grant with { Role = "publish" }, (_, _, _) => { }, default, () => throw new IOException("ishga tushmasligi kerak")));

    private static async Task Reject<T>(Func<Task> action) where T : Exception
    {
        try { await action(); }
        catch (T) { return; }
        throw new InvalidDataException("Yaroqsiz blok qabul qilindi.");
    }

    private static void Write(Stream output, byte[] data)
    {
        Span<byte> header = stackalloc byte[4];
        BinaryPrimitives.WriteInt32BigEndian(header, data.Length);
        output.Write(header);
        output.Write(data);
        output.Flush();
    }

    [SupportedOSPlatform("windows")]
    private static void SendVideo()
    {
        var stream = Console.OpenStandardOutput();
        SendProfile(stream, 1280, 720, 15, 0xff00dc00);
        SendProfile(stream, 1920, 1080, 30, 0xffdc0000);
        // Chromium 156 dan yozib olingan sun'iy tasvir (1670x1080, kodlangan 1680x1088), Media.exe bloklari ko'rinishida: 8 AU WebRTC orqali
        // (OpenH264, Baseline; tepasi qizil, pasti ko'k), so'ng 4 AU macOS VideoToolbox (High, CABAC, 8x8; tepasi ko'k, pasti qizil).
        // O'ng chekkada 38 px oq ustun.
        using var chromium = typeof(Program).Assembly.GetManifestResourceStream("chromium-1670x1080.blocks")!;
        chromium.CopyTo(stream);
        stream.Flush();
    }

    [SupportedOSPlatform("windows")]
    private static void SendProfile(Stream stream, int width, int height, int fps, uint color)
    {
        using var encoder = new H264Encoder(width, height, fps);
        var image = new byte[width * height * 4];
        MemoryMarshal.Cast<byte, uint>(image.AsSpan()).Fill(color);
        for (int i = 0; i < 20; i++) encoder.Encode(image, width * 4, unit => Write(stream, unit));
        encoder.Drain(unit => Write(stream, unit));
    }

    private const int TailFrames = 4;
    private const string OversizeSps = "6742C033D9403C0043EC05A810100A000003000200000300781E3064B0";
    // Y yashil, R qizil, B ko'k, W oq.
    private static readonly string[] Frames = ["1280x720 YYY", "1920x1080 RRR", "1670x1080 RBW", "1670x1080 BRW"];

    private static char Color(byte[] pixels, int index)
    {
        var (b, g, r) = (pixels[index * 4] >= 160, pixels[index * 4 + 1] >= 160, pixels[index * 4 + 2] >= 160);
        return (b, g, r, pixels[index * 4 + 3]) switch
        {
            (false, true, false, 255) => 'Y', (false, false, true, 255) => 'R', (true, false, false, 255) => 'B', (true, true, true, 255) => 'W', _ => '?',
        };
    }

    [SupportedOSPlatform("windows")]
    private static async Task WindowsPipe()
    {
        var self = Path.Combine(AppContext.BaseDirectory, "WatchPipeCheck.exe");
        // Faqat shu sinovning chiqish katalogida mahalliy kanal uchlarini ishga tushiramiz.
        var paths = new List<string>();
        try
        {
            // Faqat Media.exe: ruxsatni xizmat quvurdan beradi, Go brokeri (`NetSchool.Watch.exe`) yo'q.
            foreach (var name in new[] { "NetSchool.Media.exe" })
            {
                var path = Path.Combine(AppContext.BaseDirectory, name);
                File.Copy(self, path, overwrite: false);
                paths.Add(path);
            }
            var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var expected = 0;
            var tail = 0;
            var note = "";
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            var session = StudentWatchSession.RunAsync(Grant, (width, height, pixels) =>
            {
                if (pixels.Length != width * height * 4) throw new InvalidDataException("Dekodlangan BGRA uzunligi mos kelmadi.");
                // Chap yuqori, chap pastki va o'ng pastki burchak ranglari.
                var frame = $"{width}x{height} {Color(pixels, 0)}{Color(pixels, (height - 1) * width)}{Color(pixels, height * width - 1)}";
                if (frame != Frames[expected] && (++expected == Frames.Length || frame != Frames[expected]))
                    throw new InvalidDataException($"Kadrlar tartibi, o'lchami yoki rangi xato: {frame}.");
                // Oxirgi to'rt AU dan keyin oqim ochiq qoladi va `Drain` chaqirilmaydi: bitta kadrni ushlagan dekoder ham o'tmaydi.
                if (expected == Frames.Length - 1 && ++tail == TailFrames) received.TrySetResult();
            }, stop.Token, note: value => note = value);
            try
            {
                if (await Task.WhenAny(received.Task, session) == session) await session;
                await received.Task.WaitAsync(stop.Token);
            }
            catch (Exception e) when (!received.Task.IsCompletedSuccessfully)
            {
                throw new InvalidDataException($"Kadrlar to'liq kelmadi: {Frames[Math.Min(expected, Frames.Length - 1)]}, oxirgi {TailFrames} tadan {tail} tasi ({note}).", e);
            }
            finally
            {
                await stop.CancelAsync();
                try { await session.WaitAsync(TimeSpan.FromSeconds(6)); }
                // To'xtatilgan yoki yiqilgan sessiya; haqiqiy sabab yuqorida. Kadrlar kelmagan bo'lsa raqamli xabarni almashtirmaydi.
                catch (Exception e) when (!received.Task.IsCompletedSuccessfully || e is IOException or OperationCanceledException) { }
            }
            Console.WriteLine($"Dekoder raqamlari: {note}");
            Console.WriteLine("Windows kanalida quvur ruxsati Media.exe ga yetdi, 720p yashil, 1080p qizil va Chromium 1670x1080 (Baseline, High) kadrlari dekodlandi, media jarayoni yopildi.");
        }
        finally { foreach (string path in paths) File.Delete(path); }
    }
}
