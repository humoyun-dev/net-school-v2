using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;

namespace NetSchool.Student.Windows;

// UI tomonining ko'rinadigan yuzasi: ServiceLink uni faqat UI oqimida chaqiradi.
internal interface IStudentSurface
{
    void LinkChanged(bool up);
    void StatusChanged(AgentStatus status);
    // Agent ishga tushmadi (holat kelmaydi): profil yo'q yoki buzilgan.
    void EnrollmentChanged(EnrollmentIssue issue);
    // Chizilgani tasdiqlangach `true`; muddat, yopilish yoki bekor qilishda `false`.
    Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct);
    void Notice(NoticeMessage notice);
    void WallpaperChanged(WallpaperState state);
}

// O'quvchi oynasining xizmat bilan yagona aloqasi (per-session quvur). UI hubga ulanmaydi: hamma narsa xizmatdan keladi.
// Ulanish uzilsa yoki xizmat protokolni buzsa, ulanish yopiladi va qayta uriniladi (quvur nusxasi bitta, nom o'zgarmaydi).
// Birinchi yozuv `hello`: xizmat UI 15 s ichida ulanmasa uni o'ldiradi, shuning uchun ulanish tez bo'lishi kerak.
internal sealed class ServiceLink : IAsyncDisposable
{
    internal delegate Task<Stream> Connector(CancellationToken ct);

    private static readonly TimeSpan WriteTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan FirstRetry = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan MaxRetry = TimeSpan.FromSeconds(3);
    // Contract (`commands.ts`): xabar matni 1..500 belgi. UI ham chegaralaydi (xizmat yoki hub xatosiga qarshi).
    internal const int MaxMessageChars = 500;

    private readonly Connector connect;
    private readonly Control ui;
    private readonly IStudentSurface surface;
    private readonly string version;
    // Asosiy displeyning JPEG kadri yoki null (secure desktop, xato). UI oqimida emas, alohida ipda chaqiriladi.
    private readonly Func<int, byte[]?> capture;
    private int capturing;
    private readonly CancellationTokenSource stop = new();
    private readonly SemaphoreSlim writer = new(1, 1);
    private volatile Stream? current;
    private Task loop = Task.CompletedTask;

    internal ServiceLink(Connector connect, Control ui, IStudentSurface surface, string version, Func<int, byte[]?> capture)
    {
        (this.connect, this.ui, this.surface, this.version, this.capture) = (connect, ui, surface, version, capture);
    }

    // Quvur xizmat bergan nom bo'yicha, server SCM'dagi `NetSchoolStudent` jarayoni ekani tekshirilib ulanadi.
    internal static Connector Production(string pipeName) => ct => Task.Run<Stream>(() =>
        NetSchool.Service.StudentPipeClient.Connect(pipeName, NetSchool.Service.Scm.ProcessId(NetSchool.Service.StudentPipeClient.ServiceName), TimeSpan.FromSeconds(2)), ct);

    internal bool Connected => current != null;

    // Ekran yozuvi (xizmat `recording`/`recordingStop` yuboradi); UI oqimida chaqiriladi. Quvur uzilsa `Abort`: yozuv va ko'rsatkich to'xtaydi.
    internal IRecordingHost? Recording { get; set; }

    // O'qituvchi ekrani va o'quvchi taqdimoti (xizmat `show`/`showClose`/`showConfirm` yuboradi); UI oqimida chaqiriladi. Quvur uzilsa `Abort`.
    internal IShowHost? Show { get; set; }

    // Dars fayli va topshiriq (o'quvchi huquqi bilan). Quvur uzilsa `Reset`.
    internal FileSaver? Files { get; set; }

    // Joriy ulanishga yozadi (yozuv: `recordingStarted`, `recordingSegment` baytlari bilan, `recordingFailed`, `recordingStopped`). false: yetmadi.
    internal Task<bool> SendCurrentAsync(PipeMessage message, byte[]? bytes) => SendAsync(current, message, bytes ?? ReadOnlyMemory<byte>.Empty);

    internal void Start() => loop = Task.Run(RunAsync);

    // Yordam so'rovi/qaytarib olish. `false`: xizmatga yetmadi (ulanish yo'q yoki yozib bo'lmadi). Holat o'zgarishi
    // xizmat qaytargan `status` dan bilinadi: xizmat so'rovni tashlab yuborishi mumkin (oldingisi tugamagan bo'lsa).
    internal Task<bool> SendHelpAsync(HelpAction action) => SendAsync(current, new HelpMessage { Action = action });

    private async Task RunAsync()
    {
        var delay = FirstRetry;
        while (!stop.IsCancellationRequested)
        {
            Stream? stream = null;
            var up = false;
            using var connection = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            try
            {
                stream = await connect(stop.Token);
                await WriteAsync(stream, new HelloMessage { Version = version });
                current = stream;
                up = true;
                Post(() => surface.LinkChanged(true));
                // Kutish hello dan emas, xizmatdan kelgan birinchi yaroqli kadrdan keyin qisqaradi: ulanib-uzilib turgan
                // xizmatga yoki begona serverga har 0,25 s da urilmaslik uchun.
                await ReadAsync(stream, connection.Token, () => delay = FirstRetry);
            }
            catch (Exception) when (!stop.IsCancellationRequested)
            {
                // Ulanib bo'lmadi, uzildi yoki xizmat protokolni buzdi: qayta uriniladi.
            }
            catch (Exception)
            {
                return;
            }
            finally
            {
                await connection.CancelAsync();
                if (ReferenceEquals(current, stream)) current = null;
                if (stream != null) await stream.DisposeAsync();
                Files?.Reset();
                if (up) Post(() => surface.LinkChanged(false));
                // Xizmat bilan aloqa uzildi: yozuv ruxsati endi yangilanmaydi, yozuv va ko'rsatkich darhol to'xtaydi.
                Post(() => Recording?.Abort());
                // Xizmat bilan aloqa yo'q: ko'rsatuv ijarasi yangilanmaydi, oyna va uzatish darhol yopiladi (o'quvchi to'silib qolmasin).
                Post(() => Show?.Abort());
            }
            try { await Task.Delay(delay, stop.Token); }
            catch (OperationCanceledException) { return; }
            delay = TimeSpan.FromTicks(Math.Min(delay.Ticks * 2, MaxRetry.Ticks));
        }
    }

    private async Task ReadAsync(Stream stream, CancellationToken connection, Action firstValid)
    {
        var first = true;
        while (true)
        {
            var (message, bytes) = await PipeFrame.ReadAsync(stream, connection);
            if (first && message is StatusMessage or ShowMessage or NoticeMessage or EnrollmentMessage or WallpaperMessage)
            {
                first = false;
                firstValid();
            }
            switch (message)
            {
                case EnrollmentMessage e:
                    Post(() => surface.EnrollmentChanged(e.Issue));
                    break;
                case StatusMessage s:
                    Post(() => surface.StatusChanged(s.Status));
                    break;
                case ShowMessage show:
                    Post(() => _ = PresentAsync(stream, show, connection));
                    break;
                case NoticeMessage notice:
                    Post(() => surface.Notice(notice));
                    break;
                case WallpaperMessage wallpaper:
                    Post(() => surface.WallpaperChanged(new WallpaperState(wallpaper.Lock, wallpaper.Image)));
                    break;
                case CaptureThumbnailMessage request:
                    _ = CaptureAsync(stream, request);
                    break;
                case RecordingStartMessage start:
                    Post(() => Recording?.Start(start));
                    break;
                case RecordingStopMessage stop:
                    Post(() => Recording?.Stop(stop.Gen));
                    break;
                case RecordingLeaseMessage lease:
                    Post(() => Recording?.Renew(lease.Gen, lease.LeaseMs));
                    break;
                case ShowOpenMessage open:
                    Post(() => Show?.Open(open));
                    break;
                case ShowCloseMessage close:
                    Post(() => Show?.Close(close.ShowId));
                    break;
                case ShowConfirmMessage confirm:
                    Post(() => Show?.Confirm(confirm.ShowId));
                    break;
                // Disk ishi o'qish siklini to'smaydi; xizmat javobsiz keyingi bo'lakni yubormaydi.
                case SaveMessage or SaveDataMessage when Files is { } saver:
                    _ = Task.Run(() => SendAsync(stream, saver.Save(message, bytes)));
                    break;
                case SubmitReplyMessage reply:
                    Files?.Replied(reply);
                    break;
                // UI turlari (hello, rendered, help) xizmatdan kelmaydi.
                default:
                    throw new InvalidDataException($"xizmat {message.GetType().Name} yubora olmaydi");
            }
        }
    }

    // Bir vaqtda bitta olish; band bo'lsa darhol `thumbnailNone` (xizmat bo'sh javobni "kadr yo'q" deb oladi, navbat o'smaydi).
    // Kadr 262144 baytdan katta bo'lsa ham `thumbnailNone`: sig'masa `PipeFrame` yozmaydi va ulanishni uzib yuborardi.
    private async Task CaptureAsync(Stream stream, CaptureThumbnailMessage request)
    {
        byte[]? jpeg = null;
        if (Interlocked.CompareExchange(ref capturing, 1, 0) == 0)
        {
            try { jpeg = await Task.Run(() => capture(request.MaxWidth)); }
            catch (Exception) { }
            finally { Volatile.Write(ref capturing, 0); }
        }
        if (jpeg is { Length: > 0 and <= ThumbnailLimits.MaxBytes }) await SendAsync(stream, new ThumbnailMessage { Id = request.Id }, jpeg);
        else await SendAsync(stream, new ThumbnailNoneMessage { Id = request.Id });
    }

    private async Task PresentAsync(Stream stream, ShowMessage show, CancellationToken connection)
    {
        var ok = false;
        try
        {
            ok = await surface.ShowMessageAsync(show.CommandId, Capped(show.Text), TimeSpan.FromMilliseconds(Math.Max(show.TtlMs, 0)), connection);
        }
        catch (Exception) { }
        await SendAsync(stream, new RenderedMessage { CommandId = show.CommandId, Ok = ok });
    }

    // Eng ko'pi `max` belgi, belgi (rune) chegarasida.
    internal static string Capped(string text, int max = MaxMessageChars)
    {
        if (text.Length <= max) return text;
        var end = max;
        if (char.IsHighSurrogate(text[end - 1])) end--;
        return text[..end];
    }

    // Bir oqimga bir vaqtda bitta yozuvchi. Yozib bo'lmasa yoki 5 s o'tsa ulanish yopiladi (o'qish ham tugaydi).
    private async Task<bool> SendAsync(Stream? stream, PipeMessage message, ReadOnlyMemory<byte> bytes = default)
    {
        if (stream == null || !ReferenceEquals(stream, current)) return false;
        try
        {
            await WriteAsync(stream, message, bytes);
            return true;
        }
        catch (Exception)
        {
            try { await stream.DisposeAsync(); }
            catch (Exception) { }
            return false;
        }
    }

    private async Task WriteAsync(Stream stream, PipeMessage message, ReadOnlyMemory<byte> bytes = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        timeout.CancelAfter(WriteTimeout);
        await writer.WaitAsync(timeout.Token);
        try { await PipeFrame.WriteAsync(stream, message, bytes, timeout.Token); }
        finally { writer.Release(); }
    }

    // UI oqimiga topshiriladi; yopilayotgan oynada jim tashlanadi.
    private void Post(Action action)
    {
        try
        {
            if (!ui.IsDisposed) ui.BeginInvoke(action);
        }
        catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException) { }
    }

    private int disposed;

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        // ConfigureAwait(false): UI oqimi `GetResult()` bilan kutib turganda davomi shu oqimga qaytib, o'zini bloklamasin.
        await stop.CancelAsync().ConfigureAwait(false);
        try { await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); }
        catch (Exception) { }
        stop.Dispose();
    }
}
