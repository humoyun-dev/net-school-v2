using System.Buffers;
using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using NetSchool.Client;
using NetSchool.Media.Windows;

namespace NetSchool.Teacher;

internal sealed class TeacherBroadcast : IAsyncDisposable
{
    private const int Width = 1280, Height = 720, Fps = 15;
    private readonly CancellationTokenSource lifetime;
    private readonly TaskCompletionSource ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // Faqat xom kadrni tashlaymiz. Kodlangan kadrni tashlash keyingi tasvirni ham buzishi mumkin.
    private readonly Channel<byte[]> frames = Channel.CreateBounded<byte[]>(
        new BoundedChannelOptions(1) { SingleWriter = true, SingleReader = true, FullMode = BoundedChannelFullMode.DropOldest },
        ReturnFrame);
    private RenderTargetBitmap? surface;
    private DrawingVisual? visual;
    private int disposing;
    public Task Completion { get; private set; } = Task.CompletedTask;

    private TeacherBroadcast(CancellationToken cancellation) =>
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellation);

    public static async Task<TeacherBroadcast> StartAsync(ClassroomClient client, Uri origin, Guid lessonId,
        CancellationToken cancellation)
    {
        var session = new TeacherBroadcast(cancellation);
        session.Completion = session.RunAsync(client, origin, lessonId);
        try
        {
            await Task.WhenAny(session.ready.Task, session.Completion);
            cancellation.ThrowIfCancellationRequested();
            if (session.Completion.IsCompleted)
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
        if (frame.PixelWidth != Width || frame.PixelHeight != Height || frame.Format != PixelFormats.Bgr32)
        {
            visual ??= new DrawingVisual();
            surface ??= new RenderTargetBitmap(Width, Height, 96, 96, PixelFormats.Pbgra32);
            double scale = Math.Min((double)Width / frame.PixelWidth, (double)Height / frame.PixelHeight);
            double w = frame.PixelWidth * scale, h = frame.PixelHeight * scale;
            using (var drawing = visual.RenderOpen())
            {
                drawing.DrawRectangle(Brushes.Black, null, new Rect(0, 0, Width, Height));
                drawing.DrawImage(frame, new Rect((Width - w) / 2, (Height - h) / 2, w, h));
            }
            surface.Render(visual);
            source = surface;
        }
        var bytes = ArrayPool<byte>.Shared.Rent(Width * Height * 4);
        try { source.CopyPixels(bytes, Width * 4, 0); }
        catch { ReturnFrame(bytes); throw; }
        if (!frames.Writer.TryWrite(bytes)) ReturnFrame(bytes);
    }

    private static void ReturnFrame(byte[] bytes) => ArrayPool<byte>.Shared.Return(bytes, clearArray: true);

    private async Task RunAsync(ClassroomClient client, Uri origin, Guid lessonId)
    {
        var token = lifetime.Token;
        var executable = Path.Combine(AppContext.BaseDirectory, "NetSchool.Media.exe");
        if (!File.Exists(executable)) throw new FileNotFoundException("NetSchool.Media.exe o‘qituvchi paketidan topilmadi.");
        using var child = new Process { StartInfo = new ProcessStartInfo(executable) {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = AppContext.BaseDirectory,
            RedirectStandardInput = true, StandardInputEncoding = new UTF8Encoding(false),
            RedirectStandardOutput = true, RedirectStandardError = true
        } };
        var grant = await client.StartTeacherShowAsync(lessonId, token).ConfigureAwait(false);
        Task? encoding = null, renewing = null, exited = null, diagnostics = null;
        CancellationTokenRegistration onStop = default;
        try
        {
            token.ThrowIfCancellationRequested();
            child.Start();
            onStop = token.Register(() =>
            {
                try { child.Kill(); }
                catch (InvalidOperationException) { /* Jarayon tugagan. */ }
                catch (Win32Exception)
                {
                    // EOF ham media jarayonini to‘xtatadi.
                    try { child.StandardInput.BaseStream.Close(); } catch (IOException) { }
                }
            });
            exited = child.WaitForExitAsync();
            diagnostics = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
            var input = child.StandardInput.BaseStream;
            using (var startup = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                startup.CancelAfter(TimeSpan.FromSeconds(15));
                var hello = JsonSerializer.SerializeToUtf8Bytes(new {
                    origin = origin.GetLeftPart(UriPartial.Authority), url = grant.Url.GetLeftPart(UriPartial.Authority),
                    room = grant.ShowId.ToString("D"), role = "publish", token = grant.Token, fps = Fps
                });
                var header = new byte[4];
                BinaryPrimitives.WriteInt32BigEndian(header, hello.Length);
                await input.WriteAsync(header, startup.Token).ConfigureAwait(false);
                await input.WriteAsync(hello, startup.Token).ConfigureAwait(false);
                await input.FlushAsync(startup.Token).ConfigureAwait(false);
                var output = child.StandardOutput.BaseStream;
                await output.ReadExactlyAsync(header, startup.Token).ConfigureAwait(false);
                if (BinaryPrimitives.ReadInt32BigEndian(header) != 9) throw new IOException("Media tasdig‘i yaroqsiz.");
                var ack = new byte[9];
                await output.ReadExactlyAsync(ack, startup.Token).ConfigureAwait(false);
                if (!ack.AsSpan().SequenceEqual("published"u8)) throw new IOException("Media treki ochilmadi.");
            }
            encoding = Task.Factory.StartNew(() => Encode(input, token), CancellationToken.None,
                TaskCreationOptions.LongRunning, TaskScheduler.Default);
            renewing = RenewAsync(client, lessonId, grant.ShowId, token);
            await await Task.WhenAny(encoding, renewing, exited).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            throw new IOException("Namoyish media jarayoni bilan aloqani yo‘qotdi.");
        }
        catch (Exception) when (token.IsCancellationRequested) { }
        finally
        {
            lifetime.Cancel();
            frames.Writer.TryComplete();
            var closeLease = CloseLeaseAsync(client, lessonId, grant.ShowId);
            foreach (var pending in new[] { encoding, renewing, exited, diagnostics })
            {
                if (pending != null) try { await pending.ConfigureAwait(false); } catch { /* Asosiy xato yuqorida qaytariladi. */ }
            }
            onStop.Dispose();
            while (frames.Reader.TryRead(out var frame)) ReturnFrame(frame);
            await closeLease.ConfigureAwait(false);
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
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(8));
        while (await timer.WaitForNextTickAsync(token).ConfigureAwait(false))
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
            deadline.CancelAfter(TimeSpan.FromSeconds(5));
            await client.RenewTeacherShowAsync(lessonId, showId, deadline.Token).ConfigureAwait(false);
        }
    }

    private void Encode(Stream input, CancellationToken token)
    {
        using var encoder = new H264Encoder(Width, Height, Fps);
        ready.TrySetResult();
        var header = new byte[4];
        void WriteUnit(byte[] unit)
        {
            token.ThrowIfCancellationRequested();
            if (unit.Length is <= 0 or > 2 * 1024 * 1024) throw new InvalidDataException("H.264 kadr uzunligi yaroqsiz.");
            BinaryPrimitives.WriteInt32BigEndian(header, unit.Length);
            input.Write(header);
            input.Write(unit);
            input.Flush();
        }
        while (frames.Reader.WaitToReadAsync(token).AsTask().GetAwaiter().GetResult())
        {
            if (!frames.Reader.TryRead(out var pixels)) continue;
            try
            {
                token.ThrowIfCancellationRequested();
                encoder.Encode(pixels, Width * 4, WriteUnit);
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
