using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

namespace NetSchool.Student.Windows;

// O'quvchi sessiyasidagi oyna (D02). Asosiy oynasi yo'q: holat oynasi Ctrl+Alt+Y bilan ochiladi, xabarlar va bildirishnomalar
// xizmat yuborganda chiqadi. Jarayon hubga ulanmaydi; xizmatga `--pipe <nom>` quvuri orqali ulanadi (nomni xizmat beradi).
internal static class Program
{
    [STAThread]
    private static int Main(string[] args) => Run(args, ServiceLink.Production);

    // `connector`: quvur nomidan ulanish. Ishlab chiqarishda SCM'dagi xizmat PID i tekshiriladi; sinov (Wine'da xizmat yo'q) o'zinikini beradi.
    internal static int Run(string[] args, Func<string, ServiceLink.Connector> connector)
    {
        // Noto'g'ri yoki yo'q quvur nomi: ulanadigan joy yo'q. Xizmat UI ni o'zi, to'g'ri nom bilan ochadi.
        if (args is not ["--pipe", var pipe] || !StudentPipeClient.IsValidName(pipe)) return 2;
        // Bitta nusxa mutex bilan emas: `Local\...` nomini sessiyadagi har qanday jarayon oldindan egallab, UI ni ochilishdan
        // to'sa olardi. Xizmat har ishga tushirishda tasodifiy quvur nomi beradi va quvur faqat o'zi ochgan UI PID'ini qabul
        // qiladi, shuning uchun ikkinchi nusxa holat olmaydi (kod 3 bilan chiqmaydi, shunchaki ulana olmaydi).
        // O'quvchiga "Unhandled exception" muloqot oynasi chiqmaydi: jarayon tushadi, xizmat uni qayta ochadi.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        AppDomain.CurrentDomain.UnhandledException += (_, _) => Environment.Exit(1);
        ApplicationConfiguration.Initialize();
        Application.Run(new StudentApp(connector(pipe), Strings.For(CultureInfo.CurrentUICulture)));
        return 0;
    }
}

internal sealed class StudentApp : ApplicationContext, IStudentSurface
{
    private readonly Strings strings;
    private readonly Control ui = new();
    private readonly StatusWindow status;
    private readonly HotkeyWindow hotkey;
    private readonly ServiceLink link;
    private readonly OverlayWindows overlay;
    private readonly RecordingCapture recording;
    private readonly ShowViewer show;
    private readonly FileSaver files;
    private readonly System.Threading.Timer legacyCleanup;
    // Oboi qo'riqchisi (2 s): UI oqimida emas, `SystemParametersInfo` osilsa oyna qotmasin.
    private readonly WallpaperWatch? wallpaper;
    private readonly System.Threading.Timer? wallpaperTimer;
    private int wallpaperBusy;
    // Ctrl+Alt+Y band: oyna yopilgach uni qayta ochish yo'li yo'q. Dars boshlanganda (yordam kerak bo'ladigan payt) u o'zi
    // qayta ochiladi, lekin `ReopenEvery` dan tez emas (o'quvchini bezovta qilmaslik uchun).
    private bool hotkeyBusy;
    private long reopened;
    private Guid? lesson;

    // `capture`: xizmat so'raganda ekran kadri (sinov almashtiradi).
    // `recordingPorts`: sinov soxta kadr oluvchi va kodlovchi beradi (ko'rsatkich haqiqiy).
    // `documents`: dars fayllari saqlanadigan papka (standart `Documents\NetSchool`).
    internal StudentApp(ServiceLink.Connector connect, Strings strings, bool registerHotkey = true, Func<int, byte[]?>? capture = null,
        Func<ServiceLink, RecordingPorts>? recordingPorts = null, Func<ServiceLink, ShowPorts>? showPorts = null, string? legacyRoaming = null, Action<string>? recordingLog = null,
        Func<string>? documents = null)
    {
        this.strings = strings;
        _ = ui.Handle;
        link = new ServiceLink(connect, ui, this, BuildVersion.Of(typeof(StudentApp).Assembly), capture ?? ScreenCapture.Jpeg);
        recording = new RecordingCapture(recordingPorts?.Invoke(link) ?? new RecordingPorts(
            // Yozuv o'quvchiga bildirilmaydi (egasi qarori 2026-12-23): ko'rinmas ko'rsatkich. "Sinfga ko'rsatilmoqda" belgisi (:76) ko'rinadigan qoladi.
            () => new NullRecordingIndicator(),
            profile => new GdiFrameGrabber(profile),
            profile => new H264VideoEncoder(profile),
            link.SendCurrentAsync,
            () => SystemInformation.PrimaryMonitorSize.Width), recordingLog);
        link.Recording = recording;
        show = new ShowViewer(ui, showPorts?.Invoke(link) ?? new ShowPorts(
            frames => new WatchWindow(frames, strings),
            () => new PresentIndicator(strings),
            (grant, present, note, token) => StudentWatchSession.RunAsync(grant, present, token, note: note),
            (grant, indicator, token) => PresentSession.RunAsync(grant, indicator, PresentPorts.Production, token),
            link.SendCurrentAsync,
            key => NoticeWindow.Show(strings[key])));
        link.Show = show;
        files = new FileSaver(documents ?? FileSaver.Documents, link.SendCurrentAsync);
        link.Files = files;
        status = new StatusWindow(strings, link.SendHelpAsync, (path, lesson) => Task.Run(() => files.SubmitAsync(path, lesson)));
        overlay = new OverlayWindows(ui, strings);
        hotkey = new HotkeyWindow(ShowStatus);
        // Ctrl+Alt+Y band bo'lsa o'quvchida holat oynasiga yo'l qolmaydi: oyna darhol ochiladi va sabab uning notice qatorida.
        if (registerHotkey && !hotkey.Register())
        {
            hotkeyBusy = true;
            status.SetHint(strings["hotkeyTaken"]);
            ShowStatus();
            reopened = Stopwatch.GetTimestamp();
        }
        // Eski Companion yozuv papkalari: shu foydalanuvchining o'z profilida, o'z huquqi bilan (xizmat ularga tegmaydi).
        var roaming = legacyRoaming ?? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        legacyCleanup = new System.Threading.Timer(_ => LegacyRecordingCleanup.Run(roaming, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()), null, TimeSpan.Zero, LegacyRecordingCleanup.Every);
        // Oboi qo'riqchisi yasalmasa ham qulf, xabar, yozuv va fayllar ishlaydi (Companion kabi).
        try
        {
            var local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NetSchool", "wallpaper");
            var shared = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "wallpaper");
            var watch = wallpaper = new WallpaperWatch(new WallpaperGuard(new WallpaperPort(local), new FileWallpaperStore(local)), shared);
            wallpaperTimer = new System.Threading.Timer(_ =>
            {
                if (Interlocked.Exchange(ref wallpaperBusy, 1) != 0) return;
                try { watch.Tick(); }
                finally { Volatile.Write(ref wallpaperBusy, 0); }
            }, null, TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(2));
        }
        catch (Exception e) { Trace.TraceError($"oboi qo'riqchisi ishga tushmadi: {e.Message}"); }
        link.Start();
    }

    public void WallpaperChanged(WallpaperState state) => wallpaper?.Update(state);

    internal StatusWindow Status => status;

    internal ServiceLink Link => link;

    internal OverlayWindows Overlay => overlay;

    internal nint HotkeyHandle => hotkey.Handle;

    internal bool HotkeyRegistered => hotkey.Registered;

    internal void ShowStatus() => status.Reveal();

    public void LinkChanged(bool up) => status.SetLinked(up);

    internal static TimeSpan ReopenEvery { get; set; } = TimeSpan.FromMinutes(10);

    public void StatusChanged(AgentStatus next)
    {
        var started = lesson == null && next.LessonId != null;
        lesson = next.LessonId;
        status.Apply(next);
        overlay.Apply(next);
        // Bloklangan ekranni o'qituvchi ekrani yoki taqdimot qoplamaydi (xizmat ham yopadi; bu holat kechikishidan himoya).
        if (next.Overlay.Locked) show.Locked();
        else show.Unlocked();
        if (hotkeyBusy && started && !status.Visible && Stopwatch.GetElapsedTime(reopened) >= ReopenEvery)
        {
            reopened = Stopwatch.GetTimestamp();
            ShowStatus();
        }
    }

    public void EnrollmentChanged(EnrollmentIssue issue) => status.SetEnrollment(issue);

    public Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct) =>
        MessageWindow.PresentAsync(strings, text, ttl, ct);

    public void Notice(NoticeMessage notice)
    {
        // Topshiriq natijasi holat oynasida ham qoladi (bildirishnoma oynasi 8 s da yopiladi). `id` siz xabar: rad javobi, qatorni oyna o'zi yozgan.
        if (notice.Id != null) status.AddResult(NoticeWindow.Describe(strings, notice), failed: notice.Kind != NoticeKind.Submitted);
        try { NoticeWindow.Show(strings, notice); }
        catch (Exception) { return; }
        // Ko'rsatildi: xizmat natijani o'chiradi (tasdiq yetmasa keyingi ulanishda qayta keladi).
        if (notice.Id is { } id) _ = link.SendCurrentAsync(new RenderedMessage { CommandId = id, Ok = true }, null);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            legacyCleanup.Dispose();
            wallpaperTimer?.Dispose();
            recording.Abort();
            show.Abort();
            link.DisposeAsync().AsTask().GetAwaiter().GetResult();
            files.Reset();
            hotkey.Dispose();
            overlay.Dispose();
            status.Quit();
            ui.Dispose();
        }
        base.Dispose(disposing);
    }
}

// Ko'rinmas yuqori darajali oyna: WM_HOTKEY unga keladi.
internal sealed partial class HotkeyWindow : NativeWindow, IDisposable
{
    private const int Id = 1, WmHotkey = 0x0312;
    private const uint Alt = 0x1, Ctrl = 0x2, NoRepeat = 0x4000, VkY = 0x59;
    private readonly Action pressed;

    internal HotkeyWindow(Action pressed)
    {
        this.pressed = pressed;
        CreateHandle(new CreateParams());
    }

    internal bool Registered { get; private set; }

    internal bool Register() => Registered = RegisterHotKey(Handle, Id, Ctrl | Alt | NoRepeat, VkY);

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmHotkey && m.WParam == Id) pressed();
        else base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (Handle == 0) return;
        if (Registered) UnregisterHotKey(Handle, Id);
        DestroyHandle();
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnregisterHotKey(nint window, int id);
}
