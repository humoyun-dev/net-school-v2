using System.Buffers;
using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Channels;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using NetSchool.Client;
using NetSchool.Media.Windows;

namespace NetSchool.Teacher;

internal sealed class TeacherBroadcast : IAsyncDisposable
{
    public BroadcastProfile Profile { get; }
    private readonly CancellationTokenSource lifetime;
    private readonly EncoderBackendStatus backend;
    internal string? EncoderLabel => backend.Label;
    private readonly TaskCompletionSource ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // Faqat xom kadrni tashlaymiz. Kodlangan kadrni tashlash keyingi tasvirni ham buzishi mumkin.
    private readonly Channel<byte[]> frames = Channel.CreateBounded<byte[]>(
        new BoundedChannelOptions(1) { SingleWriter = true, SingleReader = true, FullMode = BoundedChannelFullMode.DropOldest },
        ReturnFrame);
    private RenderTargetBitmap? surface;
    private DrawingVisual? visual;
    private int disposing;
    public Task Completion { get; private set; } = Task.CompletedTask;

    private TeacherBroadcast(BroadcastProfile profile, Action backendChanged, CancellationToken cancellation)
    {
        Profile = profile;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        backend = new EncoderBackendStatus(lifetime.Token, backendChanged);
    }

    public static async Task<TeacherBroadcast> StartAsync(ClassroomClient client, Uri origin, Guid lessonId,
        BroadcastProfile profile, Action backendChanged, CancellationToken cancellation)
    {
        var session = new TeacherBroadcast(profile, backendChanged, cancellation);
        session.Completion = session.RunAsync(client, origin, lessonId);
        try
        {
            await Task.WhenAny(session.ready.Task, session.Completion);
            cancellation.ThrowIfCancellationRequested();
            if (session.lifetime.IsCancellationRequested || session.Completion.IsCompleted)
            {
                await session.Completion;
                throw new IOException("Namoyish boshlanmasdan tugadi.");
            }
            return session;
        }
        catch
        {
            await session.DisposeAsync();
            throw;
        }
    }

    // WPF oqimida tanlangan kadrning mustaqil nusxasini olamiz. Enkoder va kanalni bu yerda kutmaymiz.
    public void Submit(BitmapSource frame)
    {
        if (lifetime.IsCancellationRequested || Completion.IsCompleted) return;
        BitmapSource source = frame;
        if (frame.PixelWidth != Profile.Width || frame.PixelHeight != Profile.Height || frame.Format != PixelFormats.Bgr32)
        {
            visual ??= new DrawingVisual();
            surface ??= new RenderTargetBitmap(Profile.Width, Profile.Height, 96, 96, PixelFormats.Pbgra32);
            double scale = Math.Min((double)Profile.Width / frame.PixelWidth, (double)Profile.Height / frame.PixelHeight);
            double w = frame.PixelWidth * scale, h = frame.PixelHeight * scale;
            using (var drawing = visual.RenderOpen())
            {
                drawing.DrawRectangle(Brushes.Black, null, new Rect(0, 0, Profile.Width, Profile.Height));
                drawing.DrawImage(frame, new Rect((Profile.Width - w) / 2, (Profile.Height - h) / 2, w, h));
            }
            surface.Render(visual);
            source = surface;
        }
        var bytes = ArrayPool<byte>.Shared.Rent(Profile.Width * Profile.Height * 4);
        try { source.CopyPixels(bytes, Profile.Width * 4, 0); }
        catch { ReturnFrame(bytes); throw; }
        if (!frames.Writer.TryWrite(bytes)) ReturnFrame(bytes);
    }

    private static void ReturnFrame(byte[] bytes) => ArrayPool<byte>.Shared.Return(bytes, clearArray: true);

    private async Task RunAsync(ClassroomClient client, Uri origin, Guid lessonId)
    {
        var token = lifetime.Token;
        var executable = Path.Combine(AppContext.BaseDirectory, "NetSchool.Media.exe");
        if (!File.Exists(executable)) throw new FileNotFoundException("NetSchool.Media.exe o‘qituvchi paketidan topilmadi.");
        try
        {
            await ShowHold.RunAsync(cancel => client.StartTeacherShowAsync(lessonId, cancel),
                (grant, onAir, cancel) => PublishAsync(executable, origin, grant, onAir, cancel),
                (showId, cancel) => RenewAsync(client, lessonId, showId, cancel),
                showId => CloseLeaseAsync(client, lessonId, showId), Task.Delay, token).ConfigureAwait(false);
        }
        catch (Exception) when (token.IsCancellationRequested) { }
        finally
        {
            lifetime.Cancel();
            frames.Writer.TryComplete();
            while (frames.Reader.TryRead(out var frame)) ReturnFrame(frame);
        }
    }

    // Bitta nashr: media jarayoni va enkoder. Har safar yangisi, chunki sidecar birinchi blokda tayanch kadr kutadi.
    private async Task PublishAsync(string executable, Uri origin, TeacherShow grant, Action onAir, CancellationToken cancellation)
    {
        using var attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        var token = attempt.Token;
        var feedback = new PublisherFeedback();
        using var child = new Process { StartInfo = new ProcessStartInfo(executable) {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = AppContext.BaseDirectory,
            RedirectStandardInput = true, StandardInputEncoding = new UTF8Encoding(false),
            RedirectStandardOutput = true, RedirectStandardError = true
        } };
        Task? encoding = null, exited = null, diagnostics = null, reading = null;
        CancellationTokenRegistration onStop = default;
        try
        {
            token.ThrowIfCancellationRequested();
            child.Start();
            int childStopping = 0;
            void StopChild()
            {
                if (Interlocked.Exchange(ref childStopping, 1) != 0) return;
                try { child.Kill(); }
                catch (InvalidOperationException) { /* Jarayon tugagan. */ }
                catch (Win32Exception)
                {
                    // EOF ham media jarayonini to‘xtatadi.
                    try { child.StandardInput.BaseStream.Close(); } catch (IOException) { }
                }
            }
            onStop = token.Register(StopChild);
            exited = child.WaitForExitAsync();
            diagnostics = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
            var input = child.StandardInput.BaseStream;
            var output = child.StandardOutput.BaseStream;
            using (var startup = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                using var abortStartup = startup.Token.Register(StopChild);
                startup.CancelAfter(TimeSpan.FromSeconds(15));
                var hello = Profile.PublishHello(origin, grant);
                var header = new byte[4];
                BinaryPrimitives.WriteInt32BigEndian(header, hello.Length);
                await input.WriteAsync(header, startup.Token).ConfigureAwait(false);
                await input.WriteAsync(hello, startup.Token).ConfigureAwait(false);
                await input.FlushAsync(startup.Token).ConfigureAwait(false);
                await PublisherFeedback.ReadPublishedAsync(output, startup.Token).ConfigureAwait(false);
            }
            reading = Task.Run(() => feedback.ReadRequestsAsync(output, StopChild, token));
            encoding = Task.Factory.StartNew(() => Encode(input, feedback, onAir, token), CancellationToken.None,
                TaskCreationOptions.LongRunning, TaskScheduler.Default);
            await await Task.WhenAny(reading, encoding, exited).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            throw new IOException("Namoyish media jarayoni bilan aloqani yo‘qotdi.");
        }
        finally
        {
            attempt.Cancel();
            foreach (var pending in new[] { reading, encoding, exited, diagnostics })
            {
                if (pending != null) try { await pending.ConfigureAwait(false); } catch { /* Asosiy xato yuqorida qaytariladi. */ }
            }
            onStop.Dispose();
        }
    }

    private static async Task CloseLeaseAsync(ClassroomClient client, Guid lessonId, Guid showId)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        try { await client.StopTeacherShowAsync(lessonId, showId, deadline.Token).ConfigureAwait(false); }
        catch (Exception ex) when (ex is System.Net.Http.HttpRequestException or OperationCanceledException or ObjectDisposedException)
        { /* Mahalliy oqim to‘xtagan. Hub oxirgi yangilashdan 30 soniya o‘tgach ijarani tugatadi. */ }
    }

    private static async Task RenewAsync(ClassroomClient client, Guid lessonId, Guid showId, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        await client.RenewTeacherShowAsync(lessonId, showId, deadline.Token).ConfigureAwait(false);
    }

    private void Encode(Stream input, PublisherFeedback feedback, Action onAir, CancellationToken token)
    {
        feedback.CheckActive(token);
        using var encoder = new H264Encoder(Profile.Width, Profile.Height, Profile.Fps, token);
        feedback.CheckActive(token);
        backend.Observe(encoder.IsHardwareAccelerated);
        ready.TrySetResult();
        onAir();
        var header = new byte[4];
        void WriteUnit(byte[] unit)
        {
            feedback.CheckActive(token);
            if (unit.Length is <= 0 or > 2 * 1024 * 1024) throw new InvalidDataException("H.264 kadr uzunligi yaroqsiz.");
            BinaryPrimitives.WriteInt32BigEndian(header, unit.Length);
            input.Write(header);
            feedback.CheckActive(token);
            input.Write(unit);
            feedback.CheckActive(token);
            input.Flush();
        }
        while (frames.Reader.WaitToReadAsync(token).AsTask().GetAwaiter().GetResult())
        {
            if (!frames.Reader.TryRead(out var pixels)) continue;
            try
            {
                // Faqat MTA egasi va faqat tasdiqlangan navbatdagi xom kadr uchun. Kodek rad etsa odatdagidek davom etadi.
                if (feedback.TakeRequest(token)) encoder.TryRequestKeyFrame();
                feedback.CheckActive(token);
                encoder.Encode(pixels, Profile.Width * 4, WriteUnit);
                backend.Observe(encoder.IsHardwareAccelerated);
            }
            finally { ReturnFrame(pixels); }
        }
    }

    public async ValueTask DisposeAsync()
    {
        bool first = Interlocked.Exchange(ref disposing, 1) == 0;
        if (first) lifetime.Cancel();
        try { await Completion.ConfigureAwait(false); }
        finally { if (first) lifetime.Dispose(); }
    }
}
