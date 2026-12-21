using System.Runtime.Versioning;
using NetSchool.Device.Ipc;

namespace NetSchool.Student.Windows;

// ServiceLink'ning ko'rsatuv qismi: xizmatdan kelgan buyruqlar UI oqimida chaqiriladi.
internal interface IShowHost
{
    void Open(ShowOpenMessage message);
    void Close(Guid showId);
    // Hubda ko'rsatuv hali faol (xizmat tekshirgan).
    void Confirm(Guid showId);
    // Dars qulflandi: oyna yoki uzatish darhol to'xtaydi.
    void Locked();
    // Quvur uzildi yoki UI yopilmoqda: hech narsa yuborilmaydi, oyna va uzatish darhol to'xtaydi.
    void Abort();
}

internal sealed record ShowPorts(
    Func<WatchFrames, WatchWindow> Window,
    Func<IRecordingIndicator> Indicator,
    // `StudentWatchSession.RunAsync`: dekodlangan kadrlarni `present` ga beradi; token bekor qilinsa yoki media tugasa qaytadi.
    Func<MediaGrant, Action<int, int, byte[]>, CancellationToken, Task> Watch,
    // `PresentSession.RunAsync`: belgi ko'rinib turgan paytda asosiy ekranni kodlab nashr qiladi.
    Func<MediaGrant, IRecordingIndicator, CancellationToken, Task> Present,
    // Xizmatga yuboradi; false: yetmadi.
    Func<PipeMessage, byte[]?, Task<bool>> Send);

// O'qituvchi ekrani va o'quvchi taqdimoti UI tomoni (ADR 0020). Bitta ko'rsatuv: yangi `show` eskisini yopadi. Oyna/uzatish quyidagi hollarda yopiladi:
// xizmat `showClose` yubordi (lock, hub uzilishi, ko'rsatuv tugadi), `show` boshqa id bilan keldi, lock holati, quvur uzildi, 12 s `showConfirm`
// kelmadi, 20 s dekodlangan kadr kelmadi (`WatchFrames`), Windows sessiyasi qulflandi/uzildi, media jarayoni tugadi yoki belgi yo'qoldi.
// O'zi aniqlagan sabablarda (xizmat yopmagan) `showFailed{id}` yuboriladi: xizmat shu id ni 60 s qayta ochmaydi. Eski id ga kelgan `showClose`
// yangi oynaga ta'sir qilmaydi. O'quvchidan hech nima so'ralmaydi.
internal sealed class ShowViewer : IShowHost
{
    // `ShowController.ConfirmTimeout` (xizmat tomoni 5 s da yuboradi); sinov qisqartiradi.
    internal static TimeSpan ConfirmTimeout { get; set; } = TimeSpan.FromSeconds(12);
    private static readonly TimeSpan Tick = TimeSpan.FromMilliseconds(500);
    internal const int MaxToken = 8192;

    private readonly Control ui;
    private readonly ShowPorts ports;
    private readonly TimeProvider clock;
    private Session? current;
    private bool locked;

    internal ShowViewer(Control ui, ShowPorts ports, TimeProvider? clock = null)
    {
        (this.ui, this.ports) = (ui, ports);
        this.clock = clock ?? TimeProvider.System;
    }

    internal Guid? CurrentId => current?.Id;

    private sealed class Session(ShowOpenMessage message, long confirmed)
    {
        public Guid Id { get; } = message.ShowId;
        public ShowRole Role { get; } = message.Role;
        public CancellationTokenSource Cancel { get; } = new();
        public long Confirmed = confirmed;
        public bool Ended;
        public ITimer? Watchdog;
        public WatchFrames? Frames;
        public WatchWindow? Window;
        public IRecordingIndicator? Indicator;
    }

    [SupportedOSPlatform("windows")]
    public void Open(ShowOpenMessage message)
    {
        // Xizmat ko'rsatuvni bloklangan ekranda ochmaydi; yo'l-yo'lakay kelgan `show` ham overlay ustini qoplamasin.
        if (locked) return;
        if (current is { } same && same.Id == message.ShowId && same.Role == message.Role)
        {
            same.Confirmed = clock.GetTimestamp();
            return;
        }
        End(current);
        if (!Valid(message))
        {
            _ = ports.Send(new ShowFailedMessage { ShowId = message.ShowId, Reason = "bad_grant" }, null);
            return;
        }
        var session = current = new Session(message, clock.GetTimestamp());
        var grant = new MediaGrant(message.ShowId, message.Role == ShowRole.Publish ? "publish" : "watch", message.Origin, message.Url, message.Token);
        session.Watchdog = clock.CreateTimer(_ => Post(() => Check(session)), null, Tick, Tick);
        if (message.Role == ShowRole.Watch) StartWatch(session, grant);
        else _ = StartPresentAsync(session, grant);
    }

    public void Close(Guid showId)
    {
        if (current is { } session && session.Id == showId) End(session);
    }

    public void Confirm(Guid showId)
    {
        if (current is { } session && session.Id == showId) session.Confirmed = clock.GetTimestamp();
    }

    public void Locked()
    {
        locked = true;
        End(current);
    }

    // Lock tushdi: xizmat ko'rsatuvni qayta ochishi mumkin.
    internal void Unlocked() => locked = false;

    public void Abort() => End(current);

    // UI hubni bilmaydi: xizmat bergan manzillar shakli bu yerda ham qat'iy tekshiriladi (begona hostga token ketmasin).
    internal static bool Valid(ShowOpenMessage m) =>
        m.ShowId != Guid.Empty && m.Token.Length is > 0 and <= MaxToken &&
        Uri.TryCreate(m.Origin, UriKind.Absolute, out var origin) && origin.Scheme == Uri.UriSchemeHttps && origin.PathAndQuery == "/" && origin.UserInfo.Length == 0 &&
        Uri.TryCreate(m.Url, UriKind.Absolute, out var url) && url.Scheme == "wss" && url.AbsolutePath == "/" && url.Query.Length == 0 && url.Fragment.Length == 0 &&
        url.UserInfo.Length == 0 && url.Host == origin.Host && url.Port == origin.Port;

    [SupportedOSPlatform("windows")]
    private void StartWatch(Session session, MediaGrant grant)
    {
        var frames = session.Frames = new WatchFrames(clock);
        var window = session.Window = ports.Window(frames);
        window.Show();
        var media = Task.Run(() => ports.Watch(grant, frames.Present, session.Cancel.Token));
        // Birinchisi tugagan sabab: media jarayoni, kadr kelmadi (20 s), sessiya qulfi.
        _ = Task.WhenAny(media, frames.Ended).ContinueWith(_ => Post(() => Fail(session, media.IsCompleted ? "media" : "video")), TaskScheduler.Default);
    }

    [SupportedOSPlatform("windows")]
    private async Task StartPresentAsync(Session session, MediaGrant grant)
    {
        try
        {
            var indicator = session.Indicator = ports.Indicator();
            // Belgi chiziladi va tasdiqlanadi; SHUNDAN keyingina ekran olinadi.
            if (!await indicator.ShowAsync(session.Cancel.Token))
            {
                Fail(session, "indicator");
                return;
            }
            if (session.Ended) return;
            await Task.Run(() => ports.Present(grant, indicator, session.Cancel.Token));
            Fail(session, "media");
        }
        catch (Exception)
        {
            Fail(session, "media");
        }
    }

    // UI oqimi, har 0,5 s: tasdiq muddati va oynaning eng ustki holati.
    private void Check(Session session)
    {
        if (session.Ended) return;
        if (clock.GetElapsedTime(session.Confirmed) >= ConfirmTimeout) Fail(session, "confirm_timeout");
        else session.Window?.Reassert();
    }

    // O'zimiz aniqlagan to'xtash: oyna yopiladi va xizmat xabardor qilinadi (u shu id ni 60 s qayta ochmaydi).
    private void Fail(Session session, string reason)
    {
        if (session.Ended) return;
        End(session);
        _ = ports.Send(new ShowFailedMessage { ShowId = session.Id, Reason = reason }, null);
    }

    // Sokin yopish: xizmat so'ragan, lock yoki quvur uzildi.
    private void End(Session? session)
    {
        if (session == null || session.Ended) return;
        session.Ended = true;
        if (ReferenceEquals(current, session)) current = null;
        session.Watchdog?.Dispose();
        session.Cancel.Cancel();
        session.Indicator?.Close();
        session.Window?.Release();
        if (session.Frames is { } frames) _ = frames.DisposeAsync().AsTask();
    }

    private void Post(Action action)
    {
        try
        {
            if (!ui.IsDisposed) ui.BeginInvoke(action);
        }
        catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException) { }
    }
}
