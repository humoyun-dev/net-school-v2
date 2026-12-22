using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Xizmat sikli har qadamda konsol sessiyasini beradi (null: quvur yopiladi).
internal interface IWebPipe
{
    void Move(Session? session);
}

// Kengaytma quvuri `\\.\pipe\netschool-web-<sessiya>` (Companion `web-pipe.ts` o'rni). DACL o'quvchining har jarayonini
// kiritadi (nusxa yaratish huquqisiz), shuning uchun asosiy to'siq `identify`: faqat Chrome/Edge ochgan native host.
// Mijoz soni va qator hajmi chegaralangan; o'quvchi boshqaradigan hech narsa xizmatga istisno chiqarmaydi.
// `Policy` va `Move` faqat xizmat siklidan (bitta oqim).
internal sealed partial class WebPipeServer(Func<uint, uint, string?> identify, Action<string>? log = null) : IWebPipe, IDisposable
{
    private const int Clients = 8;
    private static readonly TimeSpan WriteTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RejectDelay = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(5);

    private (Session Session, PolicySync Policy)? _current;
    private CancellationTokenSource? _stop;

    public PolicySync? Policy { get; set; }

    public void Move(Session? session)
    {
        (Session, PolicySync)? next = session is { Id: > 0 } && Policy is { } policy ? (session, policy) : null;
        if (next == _current) return;
        _current = next;
        _stop?.Cancel();
        _stop = null;
        if (next is not var (target, sync)) return;
        var token = (_stop = new CancellationTokenSource()).Token;
        _ = Task.Run(() => OperatingSystem.IsWindows() ? ListenAsync(target, sync, token) : Task.CompletedTask, CancellationToken.None);
    }

    public void Dispose()
    {
        Policy = null;
        Move(null);
    }

    // 0x12019B: o'qish va yozish, FILE_CREATE_PIPE_INSTANCE'siz (o'quvchi shu nomda soxta nusxa ocholmaydi).
    public static string Sddl(string userSid) => $"D:P(A;;GA;;;SY)(A;;0x12019b;;;{ProcessSecurity.CheckSid(userSid)})";

    // Native host'ni Program Files'dagi brauzer ochganmi: brauzer nomi yoki null.
    [SupportedOSPlatform("windows")]
    public static string? Identify(uint pid, uint session)
    {
        using var snapshot = new ToolhelpProcesses().Take(session, kill: false);
        return BrowserProcesses.Host(snapshot.Processes, pid, session, Environment.ProcessPath!, Environment.SystemDirectory, ProgramFiles());
    }

    // Sessiyadagi boshqarilmaydigan brauzerlar (`browser.onlyManaged` receipt'i).
    [SupportedOSPlatform("windows")]
    public static IReadOnlyList<string> Unmanaged(uint session)
    {
        using var snapshot = new ToolhelpProcesses().Take(session, kill: false);
        return BrowserProcesses.Unmanaged(snapshot.Processes.Values.Where(p => p.Session == session).Select(p => p.Image), ProgramFiles());
    }

    private static string[] ProgramFiles() =>
    [
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
    ];

    [SupportedOSPlatform("windows")]
    private async Task ListenAsync(Session session, PolicySync policy, CancellationToken ct)
    {
        var name = WebPipe.Name(session.Id);
        var slots = new SemaphoreSlim(Clients);
        NamedPipeServerStream? listening = null;
        string? failed = null, rejected = null;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                NamedPipeServerStream? connected = null;
                try
                {
                    // Birinchi nusxa: nom boshqa jarayonda bo'lsa yaratilmaydi (keyinroq qayta uriniladi).
                    listening ??= Create(name, Sddl(session.UserSid), first: true);
                    await listening.WaitForConnectionAsync(ct);
                    (connected, listening) = (listening, null);
                    // Keyingi nusxa ulangani yopilmasidan oldin: nom bir lahzaga ham bo'shamaydi.
                    listening = Create(name, Sddl(session.UserSid), first: false);
                    var browser = GetNamedPipeClientProcessId(connected.SafePipeHandle, out var pid) ? identify(pid, session.Id) : null;
                    if (browser != null && slots.Wait(0))
                    {
                        _ = ServeAsync(connected, policy, browser, slots, ct);
                        connected = null;
                        failed = null;
                        continue;
                    }
                    // Bir marta: ulanib turuvchi jarayon jurnalni to'ldirmasin.
                    var reason = browser == null ? "Web quvuri: brauzer ochmagan mijoz rad etildi" : "Web quvuri: mijozlar chegarasi to'ldi";
                    if (rejected != reason) log?.Invoke(rejected = reason);
                    connected.Dispose();
                    await Task.Delay(RejectDelay, ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { connected?.Dispose(); }
                catch (Exception e)
                {
                    connected?.Dispose();
                    // Ulanmay uzilgan mijoz nusxani buzadi: qayta yaratiladi.
                    listening?.Dispose();
                    listening = null;
                    if (e.Message != failed) log?.Invoke($"Web quvuri: {e.Message}");
                    failed = e.Message;
                    try { await Task.Delay(e is IOException ? RejectDelay : RetryDelay, ct); }
                    catch (OperationCanceledException) { }
                }
            }
        }
        finally { listening?.Dispose(); }
    }

    private static NamedPipeServerStream Create(string name, string sddl, bool first)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var handle = StudentPipeServer.CreateRaw(name, sddl, first, Clients + 2);
        return new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, handle);
    }

    private async Task ServeAsync(NamedPipeServerStream pipe, PolicySync policy, string browser, SemaphoreSlim slots, CancellationToken ct)
    {
        try
        {
            await using (pipe)
            {
                // `Create` da ulanish holati berilmagan: WaitForConnectionAsync tugagach oqim o'qishga tayyor.
                await WebPipe.ServeAsync(pipe, policy, browser, WriteTimeout, ct);
            }
        }
        catch (Exception e) { log?.Invoke($"Web quvuri mijozi: {e.Message}"); }
        finally { slots.Release(); }
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
}
