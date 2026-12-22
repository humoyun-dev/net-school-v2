using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Quvurning narigi tomonidagi jarayon foydalanuvchisi; aniqlanmasa null.
internal interface IPeerIdentity
{
    string? PeerSid(SafePipeHandle h);
}

// Xizmat va guard orasidagi protokol (Go `guard/guard.go`): qator bilan ajratilgan JSON. Xizmat → guard `{"locked":…}` (o'zgarishda va
// har 5 s), guard → xizmat har buyruqqa `{"hook":"active|off|failed"}`. Ikkala tomon 15 s jimlikni uzilish deb biladi.
internal static class GuardProtocol
{
    public const string PipeName = "netschool-helper-guard";
    // Faqat SYSTEM (meros olinmaydi): administrator ham ulana olmaydi.
    public const string Sddl = "D:P(A;;GA;;;SY)";
    public const string SystemSid = "S-1-5-18";
    private const int MaxLine = 256;
    public static readonly TimeSpan Heartbeat = TimeSpan.FromSeconds(5);
    public static readonly TimeSpan StaleAfter = TimeSpan.FromSeconds(15);
    public static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(1);

    // Ikkala tomon ham shu qoidadan o'tadi: peer aniqlanmasa yoki SYSTEM bo'lmasa ulanish uziladi.
    public static bool Trusted(IPeerIdentity peers, SafePipeHandle pipe)
    {
        try { return peers.PeerSid(pipe) == SystemSid; }
        catch (Exception) { return false; }
    }

    public static byte[] Command(bool locked) => locked ? "{\"locked\":true}\n"u8.ToArray() : "{\"locked\":false}\n"u8.ToArray();

    public static byte[] Report(string hook) => Encoding.UTF8.GetBytes($"{{\"hook\":\"{hook}\"}}\n");

    public static bool DecodeCommand(ReadOnlyMemory<byte> line) =>
        Field(line, "locked") is { ValueKind: JsonValueKind.True or JsonValueKind.False } value
            ? value.GetBoolean()
            : throw new InvalidDataException("guard buyrug'i noto'g'ri");

    public static string DecodeReport(ReadOnlyMemory<byte> line) =>
        Field(line, "hook") is { ValueKind: JsonValueKind.String } value && value.GetString() is HelperComponent.Active or HelperComponent.Off or HelperComponent.Failed
            ? value.GetString()!
            : throw new InvalidDataException("guard hisoboti noto'g'ri");

    // Obyektda faqat shu maydon; ortiqcha maydon yoki qatorda ikkinchi qiymat xato.
    private static JsonElement Field(ReadOnlyMemory<byte> line, string name)
    {
        try
        {
            using var json = JsonDocument.Parse(line);
            JsonElement? found = null;
            foreach (var field in json.RootElement.EnumerateObject())
                found = field.Name == name ? field.Value.Clone() : throw new InvalidDataException("guard xabarida noma'lum maydon");
            return found ?? default;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException)
        {
            throw new InvalidDataException("guard xabari JSON emas", e);
        }
    }

    // '\n' bilan tugaydigan bitta qator. Xabarlar 20 baytdan kichik, shuning uchun baytma-bayt.
    public static async Task<ReadOnlyMemory<byte>> ReadLineAsync(Stream stream, CancellationToken ct)
    {
        var line = new byte[MaxLine];
        for (var n = 0; n < MaxLine; n++)
        {
            if (await stream.ReadAsync(line.AsMemory(n, 1), ct) == 0) throw new EndOfStreamException();
            if (line[n] == '\n') return line.AsMemory(0, n + 1);
        }
        throw new InvalidDataException("guard qatori juda uzun");
    }
}

// Xizmat tomoni (Go `guard.Link`): bloklash holatini guard'ga yetkazadi va uning hook holatini saqlaydi. Set va Hook istalgan oqimdan.
internal sealed partial class GuardLink(IPeerIdentity peers, Action<string>? log = null, TimeSpan? heartbeat = null, TimeSpan? staleAfter = null) : IKeyboardGuard
{
    private readonly SemaphoreSlim _wake = new(0);
    private volatile bool _locked;
    // null: guard ulanmagan yoki hali tekshirilgan hisobot bermagan.
    private volatile string? _hook;

    public string Hook => _hook ?? (_locked ? HelperComponent.Failed : HelperComponent.Off);

    public void Set(bool locked)
    {
        if (_locked == locked) return;
        _locked = locked;
        _wake.Release();
    }

    // Bitta doimiy quvur nusxasi bilan ulanishlarga birma-bir xizmat qiladi (nom bo'shamaydi). Bekor qilinguncha qaytmaydi.
    public async Task RunAsync(Func<NamedPipeServerStream> create, CancellationToken ct)
    {
        NamedPipeServerStream? pipe = null;
        string? last = null;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                string? failure = null;
                var served = false;
                try
                {
                    pipe ??= create();
                    await pipe.WaitForConnectionAsync(ct);
                    (last, served) = (null, true);
                    await ServeAsync(pipe, ct);
                }
                catch (Exception) when (ct.IsCancellationRequested) { break; }
                catch (Exception e) { failure = e.Message; }
                finally { _hook = null; }
                if (pipe != null) Disconnect(pipe);
                if (failure == null) continue;
                // Masalan, nomni boshqa jarayon egallagan: bir xil xato har soniyada yozilmasin.
                if (failure != last) log?.Invoke($"guard quvuri: {failure}");
                last = failure;
                // Uzilgan guard o'rniga keyingisi darhol qabul qilinadi; kutish faqat quvur yaratilmaganda yoki qabul yiqilganda.
                if (served) continue;
                try { await Task.Delay(GuardProtocol.RetryDelay, ct); }
                catch (OperationCanceledException) { break; }
            }
        }
        finally { pipe?.Dispose(); }
    }

    private async Task ServeAsync(NamedPipeServerStream pipe, CancellationToken ct)
    {
        var (beat, quiet) = ((long)(heartbeat ?? GuardProtocol.Heartbeat).TotalMilliseconds, (long)(staleAfter ?? GuardProtocol.StaleAfter).TotalMilliseconds);
        using var session = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var report = GuardProtocol.ReadLineAsync(pipe, session.Token);
        var wake = _wake.WaitAsync(session.Token);
        var verified = false;
        long sendAt = 0, staleAt = Environment.TickCount64 + quiet;
        try
        {
            while (true)
            {
                if (Environment.TickCount64 >= staleAt) throw new TimeoutException("guard jim");
                if (Environment.TickCount64 >= sendAt)
                {
                    await pipe.WriteAsync(GuardProtocol.Command(_locked), session.Token);
                    sendAt = Environment.TickCount64 + beat;
                }
                var wait = Math.Max(1, Math.Min(sendAt, staleAt) - Environment.TickCount64);
                await Task.WhenAny(report, wake, Task.Delay(TimeSpan.FromMilliseconds(wait), session.Token));
                ct.ThrowIfCancellationRequested();
                if (wake.IsCompleted)
                {
                    wake = _wake.WaitAsync(session.Token);
                    sendAt = 0;
                }
                if (!report.IsCompleted) continue;
                var hook = GuardProtocol.DecodeReport(await report);
                // Impersonatsiya uchun avval ma'lumot o'qilgan bo'lishi shart: peer birinchi hisobotdan keyin, unga ishonishdan oldin tekshiriladi.
                if (!verified && !(verified = GuardProtocol.Trusted(peers, pipe.SafePipeHandle)))
                    throw new UnauthorizedAccessException("guard jarayoni SYSTEM emas");
                _hook = hook;
                staleAt = Environment.TickCount64 + quiet;
                report = GuardProtocol.ReadLineAsync(pipe, session.Token);
            }
        }
        finally { await session.CancelAsync(); }
    }

    private static void Disconnect(NamedPipeServerStream pipe)
    {
        try { pipe.Disconnect(); }
        catch (InvalidOperationException)
        {
            // Mijoz qabul qilinmasdan uzilgan: .NET holati "kutilmoqda", nusxa to'g'ridan-to'g'ri tozalanadi.
            if (OperatingSystem.IsWindows()) DisconnectNamedPipe(pipe.SafePipeHandle);
        }
        catch (IOException) { }
    }

    [LibraryImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DisconnectNamedPipe(SafePipeHandle pipe);
}

[SupportedOSPlatform("windows")]
internal static class GuardPipe
{
    // Nom band bo'lsa Win32Exception (FILE_FLAG_FIRST_PIPE_INSTANCE): xizmat soxta quvurga ishonmaydi. `sddl` faqat sinov uchun.
    public static NamedPipeServerStream CreateServer(string name = GuardProtocol.PipeName, string sddl = GuardProtocol.Sddl) =>
        new(PipeDirection.InOut, isAsync: true, isConnected: false, StudentPipeServer.CreateRaw(name, sddl, first: true, maxInstances: 1));

    // Identification darajasi: server kimligimizni ko'radi, lekin nomimizdan ish qila olmaydi.
    public static async Task<PipeStream> ConnectAsync(string name, CancellationToken ct)
    {
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
        try
        {
            await client.ConnectAsync((int)GuardProtocol.RetryDelay.TotalMilliseconds, ct);
            return client;
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }
}

// Xizmat tomoni: ulangan mijoz tokeni `ImpersonateNamedPipeClient` bilan o'qiladi (PID emas: poyga yo'q).
[SupportedOSPlatform("windows")]
internal sealed partial class ImpersonatedPeer : IPeerIdentity
{
    public string? PeerSid(SafePipeHandle h)
    {
        if (!ImpersonateNamedPipeClient(h)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "mijoz tokeni olinmadi");
        try
        {
            using var identity = WindowsIdentity.GetCurrent(ifImpersonating: true);
            return identity?.User?.Value;
        }
        finally
        {
            // Qaytib bo'lmasa bu oqim begona token bilan davom etmasin.
            if (!RevertToSelf()) Environment.FailFast("RevertToSelf yiqildi");
        }
    }

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ImpersonateNamedPipeClient(SafePipeHandle pipe);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool RevertToSelf();
}

// Guard tomoni: quvurni yaratgan jarayonning tokeni (mijoz serverni impersonatsiya qila olmaydi).
[SupportedOSPlatform("windows")]
internal sealed partial class ServerProcessPeer : IPeerIdentity
{
    public string? PeerSid(SafePipeHandle h)
    {
        if (!GetNamedPipeServerProcessId(h, out var pid)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "server PID olinmadi");
        using var process = new KernelHandle(OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid));
        if (process.IsInvalid) throw new Win32Exception(Marshal.GetLastPInvokeError(), "server jarayoni ochilmadi");
        if (!OpenProcessToken(process, 0x0008 /* TOKEN_QUERY */, out var raw)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "server tokeni ochilmadi");
        using var token = new KernelHandle(raw);
        using var identity = new WindowsIdentity(token.DangerousGetHandle());
        return identity.User?.Value;
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int processId);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, int pid);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool OpenProcessToken(KernelHandle process, uint access, out nint token);
}
