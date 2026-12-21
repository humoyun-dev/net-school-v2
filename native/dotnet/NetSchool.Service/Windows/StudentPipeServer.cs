using System.Collections.Concurrent;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Threading.Channels;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device;
using NetSchool.Device.Ipc;

namespace NetSchool.Service;

// Agentning `IStudentUi` si quvur orqali: bitta ulanishga xizmat qiladi (`RunAsync`). UI ning birinchi xabari `hello`,
// shundan keyin oxirgi holat qayta yuboriladi (agent faqat o'zgarishni beradi). UI faqat `rendered` va `help` yuboradi;
// boshqa tur, bayt tashimaydigan turdagi bayt yoki buzilgan kadr InvalidDataException bilan ulanishni uzadi.
// Chiqish navbati yozuvchi oqimda: `Publish` bloklamaydi, holatlar birlashtiriladi, osilib qolgan UI 5 s dan keyin uziladi.
internal sealed class PipeStudentUi : IStudentUi
{
    private static readonly TimeSpan WriteTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan HelloTimeout = TimeSpan.FromSeconds(10);

    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<Guid, TaskCompletionSource<bool>> _pending = new();
    private AgentStatus? _status;
    private bool _statusQueued;
    // Joriy ulanishning chiqish navbati; `null` elementi "oxirgi holatni yubor" belgisi.
    private Channel<PipeMessage?>? _out;

    public Func<HelpAction, Task>? Help { get; set; }

    // Ulanish uzilsa (EOF, quvur xatosi, bekor qilish) jim tugaydi; protokol buzilsa InvalidDataException. Oqimni yopmaydi:
    // quvurni chaqiruvchi uzadi. Ulanish tugaganda kutilayotgan hamma xabar `false` oladi.
    public async Task RunAsync(Stream link, CancellationToken ct)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var outbox = Channel.CreateUnbounded<PipeMessage?>(new UnboundedChannelOptions { SingleReader = true });
        var writer = Task.CompletedTask;
        try
        {
            // Jim turgan ulanish yagona quvur nusxasini band qilib turmasin.
            using (var hello = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                hello.CancelAfter(HelloTimeout);
                PipeMessage first;
                try { first = await NextAsync(link, hello.Token); }
                catch (OperationCanceledException) when (!stop.IsCancellationRequested) { throw new InvalidDataException("UI 10 s ichida hello yubormadi"); }
                if (first is not HelloMessage) throw new InvalidDataException("UI ning birinchi xabari hello emas");
            }
            lock (_gate)
            {
                _out = outbox;
                _statusQueued = _status != null && outbox.Writer.TryWrite(null);
            }
            writer = WriteLoopAsync(link, outbox.Reader, stop);
            while (true)
            {
                switch (await NextAsync(link, stop.Token))
                {
                    case RenderedMessage r:
                        if (_pending.TryGetValue(r.CommandId, out var rendered)) rendered.TrySetResult(r.Ok);
                        break;
                    case HelpMessage h:
                        _ = InvokeHelpAsync(h.Action);
                        break;
                    default:
                        throw new InvalidDataException("hello faqat birinchi xabar bo'lishi mumkin");
                }
            }
        }
        catch (IOException) { }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        finally
        {
            lock (_gate)
            {
                if (_out == outbox) _out = null;
                _statusQueued = false;
            }
            outbox.Writer.TryComplete();
            await stop.CancelAsync();
            await writer;
            foreach (var pending in _pending.Values) pending.TrySetResult(false);
        }
    }

    // UI dan kelgan kadr: faqat UI turlari, bayt faqat bayt tashiydigan turda.
    private static async Task<PipeMessage> NextAsync(Stream link, CancellationToken ct)
    {
        var (message, _) = await PipeFrame.ReadAsync(link, ct);
        if (!PipeMessages.FromUi(message)) throw new InvalidDataException($"UI {message.GetType().Name} yubora olmaydi");
        if (message.Bytes != 0 && !PipeMessages.CarriesBytes(message)) throw new InvalidDataException($"{message.GetType().Name} bayt tashimaydi");
        return message;
    }

    // Yozib bo'lmasa yoki UI 5 s o'qimasa ulanish uziladi (o'qish ham to'xtaydi).
    private async Task WriteLoopAsync(Stream link, ChannelReader<PipeMessage?> reader, CancellationTokenSource stop)
    {
        try
        {
            await foreach (var queued in reader.ReadAllAsync(stop.Token))
            {
                PipeMessage? message = queued;
                if (message == null)
                    lock (_gate)
                    {
                        _statusQueued = false;
                        message = new StatusMessage { Status = _status! };
                    }
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                timeout.CancelAfter(WriteTimeout);
                await PipeFrame.WriteAsync(link, message, ReadOnlyMemory<byte>.Empty, timeout.Token);
            }
        }
        catch (Exception) { }
        finally
        {
            await stop.CancelAsync();
        }
    }

    private async Task InvokeHelpAsync(HelpAction action)
    {
        try
        {
            if (Help is { } help) await help(action);
        }
        catch (Exception) { }
    }

    public async Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct)
    {
        var rendered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            if (_out == null) return false;
            if (_pending.TryGetValue(commandId, out var older)) older.TrySetResult(false);
            _pending[commandId] = rendered;
            _out.Writer.TryWrite(new ShowMessage { CommandId = commandId, Text = text, TtlMs = (long)ttl.TotalMilliseconds });
        }
        try
        {
            return await rendered.Task.WaitAsync(ct);
        }
        finally
        {
            _pending.TryRemove(KeyValuePair.Create(commandId, rendered));
        }
    }

    // Bloklamaydi: oxirgi holat saqlanadi, navbatda bitta "holatni yubor" belgisi turadi (holatlar birlashadi).
    public void Publish(AgentStatus status)
    {
        lock (_gate)
        {
            _status = status;
            if (_out != null && !_statusQueued) _statusQueued = _out.Writer.TryWrite(null);
        }
    }

    // UI ulanmagan bo'lsa bildirishnoma tushib qoladi (o'tkinchi xabar).
    public void Notice(StudentNotice notice)
    {
        lock (_gate) _out?.Writer.TryWrite(new NoticeMessage { Kind = notice.Kind, Name = notice.Name });
    }
}

// Sessiya quvuri serveri. `\\.\pipe\netschool-student-<sessiya>`: faqat SYSTEM va sessiya foydalanuvchisi, bitta nusxa
// (FILE_FLAG_FIRST_PIPE_INSTANCE, nMaxInstances=1). GW huquqi FILE_CREATE_PIPE_INSTANCE ni ham beradi, lekin bitta
// nusxali quvurga o'quvchi ikkinchi server qo'sha olmaydi; dastak sessiya tugaguncha qayta ishlatiladi (DisconnectNamedPipe),
// nom bo'shamaydi. Har ulanishda mijoz PID i supervisor ishga tushirgan UI PID i bilan solishtiriladi.
internal sealed partial class StudentPipeServer : IDisposable
{
    private readonly NamedPipeServerStream _pipe;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _loop;
    private int _expectedPid;
    private int _rejected;

    public static string PipeName(uint session) => $@"\\.\pipe\netschool-student-{session}";

    // GR/GW: o'qish, yozish (va FILE_CREATE_PIPE_INSTANCE, lekin nusxa bitta). Boshqa foydalanuvchilar umuman kira olmaydi.
    public static string Sddl(string userSid) => $"D:P(A;;GA;;;SY)(A;;GRGW;;;{ProcessSecurity.CheckSid(userSid)})";

    private StudentPipeServer(SafePipeHandle handle, PipeStudentUi ui)
    {
        _pipe = new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, handle);
        _loop = Task.Run(() => ServeAsync(ui));
    }

    // 0: hech kim kutilmaydi (UI ishlamayapti).
    public int ExpectedPid
    {
        get => Volatile.Read(ref _expectedPid);
        set => Volatile.Write(ref _expectedPid, value);
    }

    public int Rejected => Volatile.Read(ref _rejected);

    // Nom band bo'lsa (o'quvchi jarayoni oldin yaratgan) Win32Exception: xizmat soxta quvurga ishonmaydi.
    [SupportedOSPlatform("windows")]
    public static StudentPipeServer Listen(uint session, string userSid, PipeStudentUi ui) =>
        new(CreateInstance(PipeName(session), userSid, first: true), ui);

    [SupportedOSPlatform("windows")]
    // `maxInstances` faqat sinov uchun (o'quvchi yaratgan cheksiz nusxali soxta quvur); xizmat doim bitta nusxa ochadi.
    internal static unsafe SafePipeHandle CreateInstance(string name, string userSid, bool first, uint maxInstances = 1)
    {
        const uint duplex = 0x3, overlapped = 0x4000_0000, firstInstance = 0x0008_0000, rejectRemote = 0x8;
        using var sd = ProcessSecurity.Descriptor(Sddl(userSid));
        var sa = new SecurityAttributes { Length = sizeof(SecurityAttributes), Descriptor = sd.DangerousGetHandle() };
        var handle = CreateNamedPipeW(name, duplex | overlapped | (first ? firstInstance : 0), rejectRemote, maxInstances, 64 * 1024, 64 * 1024, 0, &sa);
        if (handle == -1) throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{name} yaratilmadi");
        return new SafePipeHandle(handle, ownsHandle: true);
    }

    private async Task ServeAsync(PipeStudentUi ui)
    {
        var ct = _stop.Token;
        while (!ct.IsCancellationRequested)
        {
            var connected = false;
            try
            {
                await _pipe.WaitForConnectionAsync(ct);
                connected = true;
                // Maslahat emas, asosiy to'siq: DACL o'quvchining har jarayoniga ruxsat beradi, PID esa faqat UI niki.
                if (GetNamedPipeClientProcessId(_pipe.SafePipeHandle, out var pid) && pid != 0 && pid == ExpectedPid)
                    await ui.RunAsync(_pipe, ct);
                else
                    Interlocked.Increment(ref _rejected);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                // Buzilgan kadr, uzilish yoki ulanib-uzilgan mijoz: nusxa qayta tayyorlanadi.
                if (!connected) await Task.Delay(50, CancellationToken.None);
            }
            try
            {
                if (connected) _pipe.Disconnect();
                else DisconnectNamedPipe(_pipe.SafePipeHandle);
            }
            catch (Exception) { }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        try { _loop.Wait(TimeSpan.FromSeconds(2)); }
        catch (AggregateException) { }
        _pipe.Dispose();
        _stop.Dispose();
    }

    private struct SecurityAttributes
    {
        public int Length;
        public nint Descriptor;
        public int Inherit;
    }

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static unsafe partial nint CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBuffer, uint inBuffer,
        uint timeout, SecurityAttributes* security);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out int processId);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DisconnectNamedPipe(SafePipeHandle pipe);
}

// UI tomoni (Task 4 `ServiceLink` shu manbani ishlatadi): quvur serveri SCM'dagi `NetSchoolStudent` jarayoni ekani
// tekshiriladi, aks holda o'quvchi yaratgan soxta serverga ulanib qolinmaydi. Identification darajasi: server UI nomidan
// ish bajara olmaydi.
[SupportedOSPlatform("windows")]
internal static partial class StudentPipeClient
{
    public const string ServiceName = "NetSchoolStudent";

    public static NamedPipeClientStream Connect(uint session, int expectedServerPid, TimeSpan timeout)
    {
        var client = new NamedPipeClientStream(".", $"netschool-student-{session}", PipeDirection.InOut, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification);
        try
        {
            client.Connect(timeout);
            if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) || pid == 0 || pid != expectedServerPid)
                throw new UnauthorizedAccessException($"quvur serveri ({pid}) {ServiceName} jarayoni emas");
            return client;
        }
        catch
        {
            client.Dispose();
            throw;
        }
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int processId);
}
