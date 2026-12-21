using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.Json;
using NetSchool.Media.Windows;
using NetSchool.Student.Windows;

internal static class Program
{
    private static readonly byte[] Watch = """{"role":"watch"}"""u8.ToArray();

    private static async Task<int> Main()
    {
        try { await Run(); return 0; }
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
                case "NetSchool.Watch.exe":
                    var output = Console.OpenStandardOutput();
                    Write(output, Watch);
                    var closed = Task.Run(Console.OpenStandardInput().ReadByte);
                    while (await Task.WhenAny(closed, Task.Delay(TimeSpan.FromSeconds(5))) != closed)
                        Write(output, "active"u8.ToArray());
                    await closed;
                    return;
                case "NetSchool.Media.exe":
                    var hello = await StudentWatchSession.ReadBlockAsync(Console.OpenStandardInput(), 16 << 10, default);
                    if (!hello.SequenceEqual(Watch)) throw new InvalidDataException();
                    await Task.Factory.StartNew(SendVideo, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                    Console.OpenStandardInput().ReadByte();
                    return;
            }
        }

        StudentWatchSession.RequireWatch(Watch);
        await Reject<InvalidDataException>(() => Task.Run(() => StudentWatchSession.RequireWatch("""{"role":"publish"}"""u8.ToArray())));
        await Reject<JsonException>(() => Task.Run(() => StudentWatchSession.RequireWatch("""{"role":"publish","role":"watch"}"""u8.ToArray())));
        await Reject<InvalidDataException>(() => Task.Run(() => StudentWatchSession.RequireWatch("""{"role":"watch","Role":"publish"}"""u8.ToArray())));
        foreach (byte[] bytes in new byte[][] { [0, 0, 0, 0], [255, 255, 255, 255], [0, 0, 0, 32] })
            await Reject<InvalidDataException>(() => StudentWatchSession.ReadBlockAsync(new MemoryStream(bytes), 16, default));
        await Reject<EndOfStreamException>(() => StudentWatchSession.ReadBlockAsync(new MemoryStream([0,0,0,4,1,2]), 16, default));
        using var fragments = new MemoryStream();
        Write(fragments, Watch);
        fragments.Position = 0;
        if (!(await StudentWatchSession.ReadBlockAsync(fragments, Watch.Length, default)).SequenceEqual(Watch))
            throw new InvalidDataException("Kanal bloki o‘qilmadi.");
        Console.WriteLine("Tomosha ruxsati va kanal chegaralari tekshirildi.");
        if (OperatingSystem.IsWindows()) await WindowsPipe();
    }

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

    [SupportedOSPlatform("windows")]
    private static async Task WindowsPipe()
    {
        var self = Path.Combine(AppContext.BaseDirectory, "WatchPipeCheck.exe");
        // Faqat shu sinovning chiqish katalogida mahalliy kanal uchlarini ishga tushiramiz.
        var paths = new List<string>();
        try
        {
            foreach (var name in new[] { "NetSchool.Watch.exe", "NetSchool.Media.exe" })
            {
                var path = Path.Combine(AppContext.BaseDirectory, name);
                File.Copy(self, path, overwrite: false);
                paths.Add(path);
            }
            var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            bool sawGreen = false;
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            var session = StudentWatchSession.RunAsync((width, height, pixels) =>
            {
                if (pixels.Length != width * height * 4 || pixels[0] > 50 || pixels[3] != 255)
                    throw new InvalidDataException("Dekodlangan BGRA sinov kadri mos kelmadi.");
                if ((width, height) == (1280, 720) && pixels[1] >= 160 && pixels[2] <= 50 && !received.Task.IsCompleted)
                    sawGreen = true;
                else if ((width, height) == (1920, 1080) && pixels[2] >= 160 && pixels[1] <= 50 && sawGreen)
                    received.TrySetResult();
                else throw new InvalidDataException("720p yashil va 1080p qizil kadrlarning tartibi yoki rangi xato.");
            }, stop.Token);
            try
            {
                if (await Task.WhenAny(received.Task, session) == session) await session;
                await received.Task.WaitAsync(stop.Token);
            }
            finally
            {
                await stop.CancelAsync();
                try { await session.WaitAsync(TimeSpan.FromSeconds(6)); }
                catch (IOException) when (received.Task.IsCompletedSuccessfully) { }
                catch (OperationCanceledException) when (received.Task.IsCompletedSuccessfully) { }
            }
            Console.WriteLine("Windows kanalida 720p yashil va 1080p qizil kadrlar dekodlandi, tomosha jarayonlari yopildi.");
        }
        finally { foreach (string path in paths) File.Delete(path); }
    }
}
