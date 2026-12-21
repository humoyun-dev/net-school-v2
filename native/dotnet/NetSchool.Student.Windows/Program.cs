using System.Globalization;
using System.Runtime.InteropServices;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Service;

namespace NetSchool.Student.Windows;

// O'quvchi sessiyasidagi oyna (D02). Asosiy oynasi yo'q: holat oynasi Ctrl+Alt+Y bilan ochiladi, xabarlar va bildirishnomalar
// xizmat yuborganda chiqadi. Jarayon hubga ulanmaydi; xizmatga `--pipe <nom>` quvuri orqali ulanadi (nomni xizmat beradi).
internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // Noto'g'ri yoki yo'q quvur nomi: ulanadigan joy yo'q. Xizmat UI ni o'zi, to'g'ri nom bilan ochadi.
        if (args is not ["--pipe", var pipe] || !StudentPipeClient.IsValidName(pipe)) return 2;
        // Sessiyada bitta nusxa. Xizmat quvurni bitta UI PID'iga bog'laydi, shuning uchun bu faqat qo'lda ikkinchi ishga tushirishdan saqlaydi.
        using var single = new Mutex(true, @"Local\NetSchool.Student", out var first);
        if (!first) return 3;
        // O'quvchiga "Unhandled exception" muloqot oynasi chiqmaydi: jarayon tushadi, xizmat uni qayta ochadi.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        AppDomain.CurrentDomain.UnhandledException += (_, _) => Environment.Exit(1);
        ApplicationConfiguration.Initialize();
        Application.Run(new StudentApp(ServiceLink.Production(pipe), Strings.For(CultureInfo.CurrentUICulture)));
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

    internal StudentApp(ServiceLink.Connector connect, Strings strings, bool registerHotkey = true)
    {
        this.strings = strings;
        _ = ui.Handle;
        link = new ServiceLink(connect, ui, this, typeof(StudentApp).Assembly.GetName().Version?.ToString() ?? "0");
        status = new StatusWindow(strings, link.SendHelpAsync);
        hotkey = new HotkeyWindow(ShowStatus);
        // Ctrl+Alt+Y band bo'lsa o'quvchida holat oynasiga yo'l qolmaydi: oyna darhol ochiladi va sabab uning notice qatorida.
        if (registerHotkey && !hotkey.Register())
        {
            status.SetNotice(strings["hotkeyTaken"]);
            ShowStatus();
        }
        link.Start();
    }

    internal StatusWindow Status => status;

    internal ServiceLink Link => link;

    internal nint HotkeyHandle => hotkey.Handle;

    internal bool HotkeyRegistered => hotkey.Registered;

    internal void ShowStatus() => status.Reveal();

    public void LinkChanged(bool up) => status.SetLinked(up);

    public void StatusChanged(AgentStatus next) => status.Apply(next);

    public Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct) =>
        MessageWindow.PresentAsync(strings, text, ttl, ct);

    public void Notice(NoticeMessage notice)
    {
        try { NoticeWindow.Show(strings, notice); }
        catch (Exception) { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            link.DisposeAsync().AsTask().GetAwaiter().GetResult();
            hotkey.Dispose();
            status.Quit();
            ui.Dispose();
        }
        base.Dispose(disposing);
    }
}

// Ko'rinmas yuqori darajali oyna: WM_HOTKEY unga keladi.
internal sealed class HotkeyWindow : NativeWindow, IDisposable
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
    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(nint window, int id);
}
