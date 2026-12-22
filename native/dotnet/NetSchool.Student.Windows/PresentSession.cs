using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using NetSchool.Device;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

internal sealed record PresentPorts(
    Func<RecordingProfile, IFrameGrabber> Grabber,
    Func<RecordingProfile, IVideoEncoder> Encoder,
    // Ishga tushirilgan `NetSchool.Media.exe` (sinov Go o'rniga soxta jarayon beradi).
    Func<Process>? Media = null)
{
    // Asosiy displey: WGC (Windows 10 1903+), bo'lmasa GDI.
    [SupportedOSPlatform("windows")]
    internal static PresentPorts Production { get; } = new(
        profile => PrimaryGrabber(profile, WgcSupported, p => new WgcFrameGrabber(p)),
        profile => new H264VideoEncoder(profile));

    // `IsSupported` true bo'lsa ham asosiy displeyni olish (`CreateForMonitor`) Windows 1903 dan oldin yo'q (minimal versiya 1809):
    // WGC yaratilmasa GDI.
    [SupportedOSPlatform("windows")]
    internal static IFrameGrabber PrimaryGrabber(RecordingProfile profile, Func<bool> wgcSupported, Func<RecordingProfile, IFrameGrabber> wgc)
    {
        if (wgcSupported())
        {
            try { return wgc(profile); }
            catch (Exception) { }
        }
        return new GdiFrameGrabber(profile);
    }

    // Eski Windows'da WinRT sinfi yo'q (istisno): GDI ga o'tiladi.
    [SupportedOSPlatform("windows")]
    private static bool WgcSupported()
    {
        try { return GraphicsFrames.IsSupported; }
        catch (Exception) { return false; }
    }
}

// Shu kompyuter ekranini sinfga uzatish (UI tomoni, ADR 0020). Belgi (`PresentIndicator`) chizilib tasdiqlangandan keyin chaqiriladi: asosiy displey
// tanlash oynasisiz olinadi, 720p/15 H.264 ga kodlanadi va `NetSchool.Media.exe` (`role=publish`) orqali LiveKit'ga nashr qilinadi. O'quvchidan
// rozilik so'ralmaydi. Kadr faqat xotirada: diskka, logga yoki xizmatga yozilmaydi. Har kadrdan oldin belgi ko'rinayotgani tekshiriladi, yo'qolsa
// uzatish to'xtaydi. Token bekor qilinsa (lock, uzilish, o'qituvchi to'xtatdi) yoki media/kodlovchi/olish xato bersa metod qaytadi.
internal static class PresentSession
{
    internal static readonly RecordingProfile Profile = RecordingProfile.P720;
    // Sidecar `published` ni (trek ro'yxatga olindi) shuncha vaqtda bermasa uzatish boshlanmaydi. Sinov qisqartiradi.
    internal static TimeSpan PublishedTimeout { get; set; } = TimeSpan.FromSeconds(15);
    // Ketma-ket shuncha bo'sh (qora yoki kadr kelmagan) so'rovdan keyin olish "ishlamayapti" deb hisoblanadi: ~10 s.
    private const int MaxBlankInARow = 150;

    [SupportedOSPlatform("windows")]
    internal static async Task RunAsync(MediaGrant grant, IRecordingIndicator indicator, PresentPorts ports, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (grant.Role != "publish") throw new InvalidDataException("Taqdimot ruxsati kerak.");
        using var process = (ports.Media ?? (() => StudentWatchSession.Start("NetSchool.Media.exe")))();
        using var stop = token.Register(() => StudentWatchSession.Stop(process));
        var feedback = new PublisherFeedback();
        Task? reading = null, encoding = null;
        try
        {
            var output = process.StandardOutput.BaseStream;
            var input = process.StandardInput.BaseStream;
            using (var startup = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                startup.CancelAfter(PublishedTimeout);
                using var abort = startup.Token.Register(() => StudentWatchSession.Stop(process));
                var hello = StudentWatchSession.Hello(grant with { Fps = Profile.NominalFps }, keyframeFeedback: true);
                try
                {
                    var header = new byte[4];
                    BinaryPrimitives.WriteInt32BigEndian(header, hello.Length);
                    await input.WriteAsync(header, startup.Token);
                    await input.WriteAsync(hello, startup.Token);
                    await input.FlushAsync(startup.Token);
                    CryptographicOperations.ZeroMemory(hello);
                    await PublisherFeedback.ReadPublishedAsync(output, startup.Token);
                }
                // Muddat yoki bekor qilish jarayonni o'ldiradi, kutayotgan o'qish esa poyga bilan bekor qilish yoki oqim tugashi bo'lib uziladi:
                // chaqiruvchiga ikkala holda ham bitta istisno.
                catch (Exception) when (startup.IsCancellationRequested) { throw new OperationCanceledException(startup.Token); }
                finally { CryptographicOperations.ZeroMemory(hello); }
            }
            reading = Task.Run(() => feedback.ReadRequestsAsync(output, () => StudentWatchSession.Stop(process), token), CancellationToken.None);
            // Kodlovchi o'z oqimida yaratiladi va ishlatiladi (Media Foundation MTA).
            encoding = Task.Factory.StartNew(() => Encode(input, indicator, feedback, ports, token), CancellationToken.None,
                TaskCreationOptions.LongRunning, TaskScheduler.Default);
            await await Task.WhenAny(reading, encoding, process.WaitForExitAsync(CancellationToken.None));
            token.ThrowIfCancellationRequested();
            throw new IOException("Taqdimot media jarayoni bilan aloqani yo'qotdi.");
        }
        finally
        {
            StudentWatchSession.Stop(process);
            foreach (var pending in new[] { reading, encoding })
                if (pending != null)
                    try { await pending.WaitAsync(TimeSpan.FromSeconds(3)); }
                    catch (Exception) { /* Birinchi sabab yuqorida qaytadi. */ }
        }
    }

    [SupportedOSPlatform("windows")]
    private static void Encode(Stream input, IRecordingIndicator indicator, PublisherFeedback feedback, PresentPorts ports, CancellationToken token)
    {
        using var grabber = ports.Grabber(Profile);
        using var encoder = ports.Encoder(Profile);
        var header = new byte[4];
        void WriteUnit(byte[] unit)
        {
            feedback.CheckActive(token);
            if (unit.Length is <= 0 or > 2 * 1024 * 1024) throw new InvalidDataException("H.264 kadr uzunligi yaroqsiz.");
            BinaryPrimitives.WriteInt32BigEndian(header, unit.Length);
            input.Write(header);
            input.Write(unit);
            input.Flush();
        }
        var interval = TimeSpan.FromMilliseconds(1000.0 / Profile.NominalFps);
        var blank = 0;
        while (!token.IsCancellationRequested)
        {
            var started = Stopwatch.GetTimestamp();
            feedback.CheckActive(token);
            // Belgi yo'qolsa (yopildi, kichraydi, ekrandan chiqdi) bu kadr olinmaydi.
            if (!indicator.IsShownNow()) throw new IOException("indicator_hidden");
            if (feedback.TakeRequest(token)) encoder.TryRequestKeyFrame();
            switch (grabber.Grab((bgra, stride) => encoder.Encode(bgra, stride, WriteUnit)))
            {
                case GrabResult.Failed: throw new IOException("capture_failed");
                // UAC/Win+L: kadr yuborilmaydi (tomoshabinda oxirgi kadr qoladi), uzatish tugamaydi.
                case GrabResult.SecureDesktop: blank = 0; break;
                case GrabResult.Blank when ++blank >= MaxBlankInARow: throw new IOException("capture_blank");
                case GrabResult.Frame: blank = 0; break;
            }
            var wait = interval - Stopwatch.GetElapsedTime(started);
            if (wait > TimeSpan.Zero) token.WaitHandle.WaitOne(wait);
        }
    }
}
