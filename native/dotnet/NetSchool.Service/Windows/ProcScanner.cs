using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Bir lahzalik jarayonlar ro'yxati. Dastaklar ro'yxat yopilguncha ochiq: PID boshqa jarayonga berilmaydi, shuning uchun `Kill`
// aynan qaror qilingan jarayonni to'xtatadi.
internal interface IProcessSnapshot : IDisposable
{
    Dictionary<uint, ProcInfo> Processes { get; }
    // false: dastak yo'q yoki jarayon to'xtatilmadi.
    bool Kill(uint pid);
}

internal interface IProcessTable
{
    // `kill`: `session` dagi jarayonlarni to'xtatish huquqi bilan. Ro'yxat o'qilmasa istisno.
    IProcessSnapshot Take(uint session, bool kill);
}

// Go `procguard.Scanner`: bloklash paytida har `interval` da o'quvchi sessiyasidagi begona jarayonlarni to'xtatadi (ADR 0014 §4).
// Start va Stop bitta oqimdan (xizmat sikli), State va LastError istalgan oqimdan.
internal sealed class ProcScanner(IProcessTable table, ProcAllow allow, uint self, TimeSpan interval) : IProcessGuard
{
    private volatile string _state = HelperComponent.Off;
    private volatile Exception? _error;
    private CancellationTokenSource? _stop;
    private Thread? _thread;

    public string State => _state;
    public Exception? LastError => _error;

    public bool Start(uint session, Func<bool> armed)
    {
        Stop();
        ProcRound round;
        try
        {
            // Xato yoki yarim sozlama bilan yoqilgan guard noto'g'ri jarayonni o'ldiradi: bunday holda umuman yoqilmaydi.
            if (session == 0) throw new InvalidOperationException("session 0 qo'riqlanmaydi");
            if (allow.NetSchoolDirs.Length == 0 || allow.Kill.Length == 0) throw new InvalidOperationException("Windows kataloglari aniqlanmadi");
            using var first = table.Take(session, kill: false);
            round = new ProcRound(first.Processes, session, self, allow);
            if (!round.HasBaseline) throw new InvalidOperationException($"sessiya {session} da jarayon ko'rinmadi");
        }
        catch (Exception e)
        {
            (_state, _error) = (HelperComponent.Failed, e);
            return false;
        }
        (_state, _error) = (HelperComponent.Active, null);
        var token = (_stop = new CancellationTokenSource()).Token;
        _thread = new Thread(() =>
        {
            do Scan(session, round, armed, token);
            while (!token.WaitHandle.WaitOne(interval));
        }) { IsBackground = true, Name = "process-guard" };
        _thread.Start();
        return true;
    }

    public void Stop()
    {
        _stop?.Cancel();
        _thread?.Join();
        _stop?.Dispose();
        (_stop, _thread) = (null, null);
        (_state, _error) = (HelperComponent.Off, null);
    }

    private void Scan(uint session, ProcRound round, Func<bool> armed, CancellationToken token)
    {
        try
        {
            if (!armed()) return;
            using var now = table.Take(session, kill: true);
            foreach (var pid in round.Kills(now.Processes))
            {
                if (token.IsCancellationRequested || !armed()) return;
                // Go kabi holat `active` qoladi, sabab jurnalga tushadi.
                if (!now.Kill(pid)) _error = new IOException($"jarayon {pid} ({now.Processes[pid].Image}) to'xtatilmadi");
            }
            _state = HelperComponent.Active;
        }
        catch (Exception e) { (_state, _error) = (HelperComponent.Failed, e); }
    }
}

// Toolhelp ro'yxati + har jarayonning sessiyasi, yaratilgan vaqti va to'liq yo'li (Go `scan_windows.go`).
[SupportedOSPlatform("windows")]
internal sealed partial class ToolhelpProcesses : IProcessTable
{
    private const uint NoSession = 0xFFFF_FFFF;
    private const uint Terminate = 0x0001, QueryLimited = 0x1000, Synchronize = 0x0010_0000;
    private const int NoMoreFiles = 18;

    public IProcessSnapshot Take(uint session, bool kill)
    {
        // Shundan keyin yaratilgan jarayonning Toolhelp'dagi ParentPID'i eskirgan bo'lishi mumkin (`Stale`). Jarayon yaratilish
        // vaqti bilan bir xil (dag'al) soatda o'qiladi.
        GetSystemTimeAsFileTime(out var before);
        var list = CreateToolhelp32Snapshot(0x0002 /* TH32CS_SNAPPROCESS */, 0);
        if (list == -1) throw new Win32Exception(Marshal.GetLastPInvokeError(), "jarayonlar snapshot'i olinmadi");
        using var handle = new KernelHandle(list);
        var snapshot = new Snapshot();
        try
        {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf<ProcessEntry>() };
            for (var more = Process32FirstW(handle, ref entry); ; more = Process32NextW(handle, ref entry))
            {
                if (!more)
                {
                    var error = Marshal.GetLastPInvokeError();
                    if (error != NoMoreFiles) throw new Win32Exception(error, "jarayonlar ro'yxati o'qilmadi");
                    return snapshot;
                }
                Inspect(snapshot, entry.ProcessId, entry.ParentProcessId, session, kill, before);
            }
        }
        catch
        {
            snapshot.Dispose();
            throw;
        }
    }

    private static void Inspect(Snapshot snapshot, uint pid, uint parent, uint session, bool kill, long before)
    {
        if (pid is 0 or 4)
        {
            snapshot.Processes[pid] = new(pid, parent, 0, "", 0);
            return;
        }
        // To'xtatish huquqi faqat o'quvchi sessiyasidagi jarayon uchun so'raladi.
        var raw = kill && ProcessIdToSessionId(pid, out var first) && first == session ? OpenProcess(Terminate | QueryLimited | Synchronize, false, pid) : 0;
        var killable = raw != 0;
        if (raw == 0) raw = OpenProcess(QueryLimited | Synchronize, false, pid);
        var process = raw == 0 ? null : new KernelHandle(raw);
        // Dastak ochiq paytda qayta o'qiladi: PID boshqa jarayonga o'tgan bo'lsa ham javob dastakdagi jarayonniki.
        var own = ProcessIdToSessionId(pid, out var sid) ? sid : NoSession;
        var (created, image) = (0L, "");
        if (process != null)
        {
            if (GetProcessTimes(process, out var time, out _, out _, out _)) created = time;
            image = ProcDecision.Normalize(ImagePath(process));
        }
        snapshot.Processes[pid] = new(pid, parent, own, image, created, created != 0 && created >= before);
        // Faqat o'quvchi sessiyasidagi jarayon uchun to'xtatish dastagi saqlanadi.
        if (killable && own == session) snapshot.Keep(pid, process!);
        else process?.Dispose();
    }

    private static unsafe string ImagePath(KernelHandle process)
    {
        for (var capacity = 1024; capacity <= 32768; capacity *= 32)
        {
            var buffer = new char[capacity];
            var size = capacity;
            fixed (char* name = buffer)
                if (QueryFullProcessImageNameW(process, 0, name, ref size)) return new string(name, 0, size);
            if (Marshal.GetLastPInvokeError() != 122 /* ERROR_INSUFFICIENT_BUFFER */) break;
        }
        return "";
    }

    private sealed class Snapshot : IProcessSnapshot
    {
        private readonly Dictionary<uint, KernelHandle> _handles = [];
        public Dictionary<uint, ProcInfo> Processes { get; } = [];

        public void Keep(uint pid, KernelHandle process)
        {
            if (_handles.Remove(pid, out var old)) old.Dispose();
            _handles[pid] = process;
        }

        public bool Kill(uint pid)
        {
            if (!_handles.TryGetValue(pid, out var process)) return false;
            // Kritik jarayonni to'xtatish Windows'ni ko'k ekranga tushiradi: hech qachon. `IsProcessCritical` o'rniga u ichida
            // ishlatadigan so'rov: Wine'da o'sha funksiya stub bo'lib, chaqirgan oqimni osib qo'yadi.
            // So'rov yiqilsa ham tegilmaydi. Yagona istisno: bunday so'rov umuman yo'q (STATUS_INVALID_INFO_CLASS, Wine).
            var status = NtQueryInformationProcess(process, 29 /* ProcessBreakOnTermination */, out var critical, sizeof(uint), 0);
            if (status == 0 ? critical != 0 : status != unchecked((int)0xC000_0003)) return false;
            // Tugayotgan jarayonda TerminateProcess ERROR_ACCESS_DENIED beradi.
            return TerminateProcess(process, 1) || WaitForSingleObject(process, 0) == 0;
        }

        public void Dispose()
        {
            foreach (var process in _handles.Values) process.Dispose();
            _handles.Clear();
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public nint DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32FirstW(KernelHandle snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32NextW(KernelHandle snapshot, ref ProcessEntry entry);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint CreateToolhelp32Snapshot(uint flags, uint process);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint pid);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ProcessIdToSessionId(uint pid, out uint session);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetProcessTimes(KernelHandle process, out long created, out long exited, out long kernel, out long user);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool QueryFullProcessImageNameW(KernelHandle process, uint flags, char* name, ref int size);

    [LibraryImport("ntdll.dll")]
    private static partial int NtQueryInformationProcess(KernelHandle process, int infoClass, out uint value, int length, nint returned);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TerminateProcess(KernelHandle process, uint exitCode);

    [LibraryImport("kernel32.dll")]
    private static partial uint WaitForSingleObject(KernelHandle handle, uint milliseconds);

    [LibraryImport("kernel32.dll")]
    private static partial void GetSystemTimeAsFileTime(out long time);
}

// O'quvchining ish stoli qobig'i (Go `shell_windows.go`): aynan `%SystemRoot%\explorer.exe` shu sessiyada.
[SupportedOSPlatform("windows")]
internal sealed class ExplorerShell(SessionLauncher launcher) : IShell
{
    private readonly string _explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");

    public bool Running(uint session)
    {
        var found = false;
        foreach (var process in Process.GetProcessesByName("explorer"))
            using (process)
                found |= process.SessionId == (int)session && string.Equals(LegacyStack.ImagePath(process.Id), _explorer, StringComparison.OrdinalIgnoreCase);
        return found;
    }

    public void Ensure(uint session, string userSid)
    {
        if (!Running(session)) launcher.StartShell(new Session(session, userSid), _explorer);
    }
}
