using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using NetSchool.Device;
using NetSchool.Student.Windows;

// `--present`: haqiqiy `PresentSession` (belgi tekshiruvi, `published` kutish, kodlash tsikli, kalit kadr so'rovi), soxta olish/kodlovchi va soxta
// `NetSchool.Media.exe` jarayoni (shu sinov exe sining o'zi `--fake-media`). Haqiqiy WGC, H.264 va Go sidecar: fizik Windows.
internal static class PresentChecks
{
    private static readonly MediaGrant Grant = new(Guid.Parse("a0000000-0000-4000-8000-00000000000a"), "publish", "https://hub.school.lan:8443", "wss://hub.school.lan:8443", "tok-present");

    private sealed class Indicator : IRecordingIndicator
    {
        public volatile bool Shown = true;
        public Task<bool> ShowAsync(CancellationToken ct) => Task.FromResult(true);
        public string LastReason => "";
        public bool IsShownNow() => Shown;
        void IRecordingIndicator.Close() => Shown = false;
    }

    private sealed class Grabber(Func<int, GrabResult> script) : IFrameGrabber
    {
        private int calls;
        public int Calls => Volatile.Read(ref calls);

        public GrabResult Grab(FrameUse use)
        {
            var result = script(Interlocked.Increment(ref calls));
            if (result == GrabResult.Frame) use(new byte[16], 16);
            return result;
        }

        public void Dispose() { }
    }

    private sealed class Encoder : IVideoEncoder
    {
        public int KeyFrames, Encoded;
        public void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)
        {
            Interlocked.Increment(ref Encoded);
            emit([0, 0, 0, 1, 0x41, 0x9A, 1, 2, 3]);
        }

        public void Drain(Action<byte[]> emit) { }
        public bool TryRequestKeyFrame()
        {
            Interlocked.Increment(ref KeyFrames);
            return true;
        }

        public void Dispose() { }
    }

    internal static int RunAsync() => Scenario().GetAwaiter().GetResult();

    private static Process Media(string mode, string output)
    {
        var start = new ProcessStartInfo(Environment.ProcessPath!, ["--fake-media", mode, output])
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
        };
        var process = Process.Start(start)!;
        LastPid = process.Id;
        return process;
    }

    // Oxirgi ishga tushirilgan soxta media jarayoni (`RunAsync` Process obyektini yopadi, shuning uchun id): sinov uning to'xtaganini tekshiradi.
    private static int LastPid;

    private static bool Gone(int pid)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            return process.HasExited;
        }
        catch (ArgumentException) { return true; }
    }

    private static async Task<int> Scenario()
    {
        try
        {
            var dir = Directory.CreateTempSubdirectory("ns-present-").FullName;
            await Publishing(dir);
            await Endings(dir);
            Fallback();
            Console.WriteLine("Taqdimot: media jarayoni, belgi, olish va kalit kadr so'rovi tekshirildi.");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex);
            return 1;
        }
    }

    private static async Task Publishing(string dir)
    {
        var output = Path.Combine(dir, "a");
        var indicator = new Indicator();
        var encoder = new Encoder();
        var secure = new Grabber(n => n <= 10 ? GrabResult.SecureDesktop : GrabResult.Frame);
        using var cancel = new CancellationTokenSource();
        var session = PresentSession.RunAsync(Grant, indicator, new PresentPorts(_ => secure, _ => encoder, () => Media("publish", output)), cancel.Token);
        await CheckKit.Until(() => ReadCount(output) >= 6, "taqdimot: media jarayoniga kodlangan kadrlar yetdi", 20);
        CheckKit.Require(!session.IsCompleted, "xavfsiz ish stoli (UAC/Win+L) taqdimotni tugatmaydi");
        var hello = File.ReadAllText(output + ".hello");
        CheckKit.Require(hello.Contains("\"role\":\"publish\"") && hello.Contains("\"keyframeFeedback\":true") && hello.Contains("\"fps\":15") && hello.Contains("\"room\":\"a0000000-0000-4000-8000-00000000000a\"")
            && hello.Contains("\"token\":\"tok-present\"") && hello.Contains("\"url\":\"wss://hub.school.lan:8443\""), "media.exe birinchi bloki: publish, keyframeFeedback, 15 kadr/s, xona, token, manzil");
        await CheckKit.Until(() => Volatile.Read(ref encoder.KeyFrames) >= 1, "media.exe `keyframe` so'rovi kodlovchiga yetdi", 10);
        CheckKit.Require(secure.Calls > 10 && encoder.Encoded >= 6, "olish tsikli kadr tezligida ishlaydi");
        cancel.Cancel();
        await Assert.Cancelled(session, "token bekor qilindi: taqdimot to'xtadi");
        var child = LastPid;
        await CheckKit.Until(() => Gone(child), "token bekor qilingach media jarayoni to'xtatildi", 10);
    }

    // `IsSupported` true, lekin olish yaratilmadi (Windows 1809 da `CreateForMonitor` yo'q): GDI ga o'tiladi.
    private static void Fallback()
    {
        using var grabber = PresentPorts.PrimaryGrabber(PresentSession.Profile, () => true, _ => throw new COMException("CreateForMonitor"));
        CheckKit.Require(grabber is GdiFrameGrabber, "WGC yaratilmasa GDI olish ishlatiladi");
    }

    private static async Task Endings(string dir)
    {
        // Belgi yo'qoldi: shu kadrdan oldin tekshiriladi, uzatish tugaydi, olish to'xtaydi.
        var indicator = new Indicator();
        var grabber = new Grabber(_ => GrabResult.Frame);
        var session = PresentSession.RunAsync(Grant, indicator, new PresentPorts(_ => grabber, _ => new Encoder(), () => Media("publish", Path.Combine(dir, "b"))), CancellationToken.None);
        await CheckKit.Until(() => grabber.Calls >= 3, "belgi sinovi: uzatish ketmoqda", 20);
        indicator.Shown = false;
        var error = await Assert.Fails<IOException>(session, "belgi yo'qolsa uzatish tugaydi");
        CheckKit.Equal(error.Message, "indicator_hidden", "sabab kodi indicator_hidden");
        var calls = grabber.Calls;
        var hidden = LastPid;
        await CheckKit.Until(() => Gone(hidden), "belgi yo'qolgach media jarayoni to'xtatildi", 10);
        await Task.Delay(300);
        CheckKit.Equal(grabber.Calls, calls, "belgi yo'qolgach ekran olinmaydi");

        // Olish xatosi.
        var failing = new Grabber(n => n > 2 ? GrabResult.Failed : GrabResult.Frame);
        error = await Assert.Fails<IOException>(PresentSession.RunAsync(Grant, new Indicator(), new PresentPorts(_ => failing, _ => new Encoder(), () => Media("publish", Path.Combine(dir, "c"))), CancellationToken.None),
            "olish xatosida uzatish tugaydi");
        CheckKit.Equal(error.Message, "capture_failed", "sabab kodi capture_failed");

        // Sidecar `published` ni bermasa kadr olish boshlanmaydi.
        PresentSession.PublishedTimeout = TimeSpan.FromSeconds(1.5);
        var idle = new Grabber(_ => GrabResult.Frame);
        await Assert.Fails<OperationCanceledException>(PresentSession.RunAsync(Grant, new Indicator(), new PresentPorts(_ => idle, _ => new Encoder(), () => Media("mute", Path.Combine(dir, "d"))), CancellationToken.None),
            "`published` kelmasa taqdimot boshlanmaydi");
        CheckKit.Equal(idle.Calls, 0, "`published` dan oldin ekran olinmaydi");

        // Media jarayoni o'zi tugasa.
        await Assert.Fails<IOException>(PresentSession.RunAsync(Grant, new Indicator(), new PresentPorts(_ => new Grabber(_ => GrabResult.Frame), _ => new Encoder(), () => Media("exit", Path.Combine(dir, "e"))), CancellationToken.None),
            "media jarayoni tugasa taqdimot tugaydi");

        // Tomosha ruxsati bilan taqdimot boshlanmaydi.
        await Assert.Fails<InvalidDataException>(PresentSession.RunAsync(Grant with { Role = "watch" }, new Indicator(), new PresentPorts(_ => idle, _ => new Encoder(), () => throw new IOException("ishga tushmasligi kerak")), CancellationToken.None),
            "`watch` ruxsati bilan taqdimot boshlanmaydi");
    }

    private static int ReadCount(string output)
    {
        try
        {
            using var file = new FileStream(output + ".count", FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            return int.Parse(new StreamReader(file).ReadToEnd());
        }
        catch (Exception e) when (e is IOException or FormatException) { return 0; }
    }

    private static class Assert
    {
        internal static async Task Cancelled(Task task, string name)
        {
            try { await task.WaitAsync(TimeSpan.FromSeconds(8)); }
            catch (OperationCanceledException) { CheckKit.Ok(name); return; }
            throw new InvalidOperationException($"YIQILDI: {name} (OperationCanceledException kutilgan edi)");
        }

        internal static async Task<T> Fails<T>(Task task, string name) where T : Exception
        {
            try { await task.WaitAsync(TimeSpan.FromSeconds(20)); }
            catch (T e) { CheckKit.Ok(name); return e; }
            throw new InvalidOperationException($"YIQILDI: {name} ({typeof(T).Name} kutilgan edi)");
        }
    }

    // `--fake-media <rejim> <chiqish>`: Go sidecar o'rniga. Birinchi stdin bloki (hello) `<chiqish>.hello` ga yoziladi.
    //   publish: `published` yozadi, keyin AU bloklarini sanaydi (`<chiqish>.count`), 3-AU dan keyin bitta `keyframe` so'raydi;
    //   mute: hello ni o'qiydi, hech narsa yozmaydi; exit: hello dan keyin chiqadi.
    internal static int FakeMedia(string mode, string output)
    {
        var input = Console.OpenStandardInput();
        var stdout = Console.OpenStandardOutput();
        var hello = ReadBlock(input);
        File.WriteAllBytes(output + ".hello", hello);
        if (mode == "exit") return 3;
        if (mode == "publish") WriteBlock(stdout, "published"u8);
        var count = 0;
        try
        {
            while (true)
            {
                var unit = ReadBlock(input);
                if (mode != "publish") continue;
                // Ota jarayon fayl yozilayotganda ham o'qiydi.
                using (var file = new FileStream(output + ".count", FileMode.Create, FileAccess.Write, FileShare.ReadWrite)) file.Write(Encoding.ASCII.GetBytes((++count).ToString()));
                if (count == 3) WriteBlock(stdout, "keyframe"u8);
            }
        }
        catch (EndOfStreamException) { }
        File.WriteAllText(output + ".exit", "1");
        return 0;
    }

    private static byte[] ReadBlock(Stream stream)
    {
        var header = new byte[4];
        stream.ReadExactly(header);
        var data = new byte[BinaryPrimitives.ReadInt32BigEndian(header)];
        stream.ReadExactly(data);
        return data;
    }

    private static void WriteBlock(Stream stream, ReadOnlySpan<byte> data)
    {
        Span<byte> header = stackalloc byte[4];
        BinaryPrimitives.WriteInt32BigEndian(header, data.Length);
        stream.Write(header);
        stream.Write(data);
        stream.Flush();
    }
}
