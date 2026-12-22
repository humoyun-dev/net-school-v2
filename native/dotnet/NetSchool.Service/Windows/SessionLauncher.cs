using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;

namespace NetSchool.Service;

// UI ni o'quvchi sessiyasida ishga tushiradi (Go `session/session_windows.go`): sessiya foydalanuvchisi tokeni, tozalangan
// muhit (EnvironmentFilter), himoyalangan jarayon va ip SD (ProcessSecurity), interaktiv ish stoli, kill-on-close Job.
// Shell ishlatilmaydi: exe mutlaq yo'l, buyruq qatori qat'iy.
[SupportedOSPlatform("windows")]
internal sealed partial class SessionLauncher(string exe) : ISessionHost
{
    private const string Desktop = @"winsta0\default";
    private const uint CreateSuspended = 0x0000_0004;
    private const uint CreateUnicodeEnvironment = 0x0000_0400;
    private const uint KillOnJobClose = 0x0000_2000;
    private const uint CreateNoWindow = 0x0800_0000;

    public Session? Active() => ConsoleSessions.Active();

    // Quvur UI dan oldin (FILE_FLAG_FIRST_PIPE_INSTANCE) yaratiladi va sessiya tugaguncha ochiq turadi: nom bo'shamaydi.
    public IUiSession Open(Session session, PipeStudentUi ui) => new UiSession(this, session, StudentPipeServer.Listen(session.Id, session.UserSid, ui));

    // Jarayon to'xtatilgan holda yaratiladi: Job'ga qo'shish va `beforeResume` (quvurga kutilgan PID) birinchi
    // ko'rsatmadan oldin bajariladi. Job dastagi bola bilan birga yopiladi: xizmat qulasa yoki to'xtasa UI va uning
    // bolalari (NetSchool.Media.exe) yetim qolmaydi (aks holda UI ning bitta nusxa qoidasi qayta ishga tushirishni to'sardi).
    public unsafe IChildProcess Start(Session session, string arguments = "", Action<int>? beforeResume = null, Action? onDispose = null)
    {
        if (!Path.IsPathFullyQualified(exe)) throw new ArgumentException($"exe mutlaq yo'l bo'lishi kerak: {exe}");
        var token = UserToken(session);
        using (token)
        {
            RequireUser(token, session);
            var env = EnvironmentFilter.Serialize(EnvironmentFilter.ForStudentUi(Block(token.DangerousGetHandle()), Block(0), KnownFolders()));
            return Create(token, exe, arguments, env, session.UserSid, 0, beforeResume, onDispose);
        }
    }

    // Token yoki SID mos kelmasa sessiya keshi eskirgan: keyingi `Active` uni qayta so'raydi.
    private static KernelHandle UserToken(Session session)
    {
        if (ConsoleSessions.TryUserToken(session.Id, out var token, out var error)) return token;
        ConsoleSessions.MarkChanged();
        throw new Win32Exception(error, $"sessiya {session.Id} tokeni olinmadi");
    }

    private static void RequireUser(KernelHandle token, Session session)
    {
        using var identity = new WindowsIdentity(token.DangerousGetHandle());
        if (identity.User?.Value == session.UserSid) return;
        ConsoleSessions.MarkChanged();
        throw new InvalidOperationException($"sessiya {session.Id} foydalanuvchisi o'zgargan");
    }

    // Ish stoli qobig'ini (explorer.exe) o'quvchi nomidan qayta ochadi (Go `ShellLaunch`): standart SD, to'liq muhit va Job'siz —
    // xizmat to'xtasa ham ish stoli qoladi.
    public unsafe void StartShell(Session session, string program)
    {
        using var token = UserToken(session);
        RequireUser(token, session);
        var env = EnvironmentFilter.Serialize(Block(token.DangerousGetHandle()));
        ProcessInformation pi;
        fixed (char* app = program, line = $"\"{program}\"\0".ToCharArray(), block = env, dir = Path.GetDirectoryName(program)!, desktop = Desktop)
        {
            var si = new StartupInfo { Size = sizeof(StartupInfo), Desktop = desktop };
            if (!CreateProcessAsUserW(token, app, line, null, null, false, CreateUnicodeEnvironment, block, dir, &si, &pi))
                throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{program} ishga tushmadi");
        }
        new KernelHandle(pi.Thread).Dispose();
        new KernelHandle(pi.Process).Dispose();
    }

    // Klaviatura guard'i (Go `StartAsSystemInSession`): xizmatning SYSTEM tokeni nusxasiga sessiya raqami yoziladi (SeTcbPrivilege).
    // O'quvchi ACE'si yo'q: uni Vazifalar menejeridan yopib bo'lmaydi. Muhit SYSTEM tokeniniki.
    public unsafe IChildProcess StartSystem(string program, uint sessionId, string arguments)
    {
        if (!Path.IsPathFullyQualified(program)) throw new ArgumentException($"exe mutlaq yo'l bo'lishi kerak: {program}");
        // TOKEN_DUPLICATE | TOKEN_QUERY
        if (!OpenProcessToken(-1, 0x0002 | 0x0008, out var raw)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "o'z tokenimiz ochilmadi");
        using var self = new KernelHandle(raw);
        // TOKEN_QUERY | DUPLICATE | ASSIGN_PRIMARY | ADJUST_DEFAULT | ADJUST_SESSIONID; SecurityImpersonation, TokenPrimary.
        if (!DuplicateTokenEx(self, 0x0008 | 0x0002 | 0x0001 | 0x0080 | 0x0100, 0, 2, 1, out var copy))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), "token nusxalanmadi");
        using var token = new KernelHandle(copy);
        if (!SetTokenInformation(token, 12 /* TokenSessionId */, &sessionId, sizeof(uint)))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"tokenga sessiya {sessionId} yozilmadi");
        var env = EnvironmentFilter.Serialize(Block(token.DangerousGetHandle()));
        return Create(token, program, arguments, env, "", CreateNoWindow, null, null);
    }

    private static unsafe IChildProcess Create(KernelHandle token, string program, string arguments, string env, string userSid, uint flags,
        Action<int>? beforeResume, Action? onDispose)
    {
        using var processSd = ProcessSecurity.Descriptor(ProcessSecurity.ProtectedSddl(userSid));
        using var threadSd = ProcessSecurity.Descriptor(ProcessSecurity.ThreadSddl(userSid));
        var job = NewJob();
        try
        {
            var processSa = new SecurityAttributes { Length = sizeof(SecurityAttributes), Descriptor = processSd.DangerousGetHandle() };
            var threadSa = new SecurityAttributes { Length = sizeof(SecurityAttributes), Descriptor = threadSd.DangerousGetHandle() };
            var command = ($"\"{program}\"" + (arguments.Length > 0 ? " " + arguments : "") + "\0").ToCharArray();
            var directory = Path.GetDirectoryName(program)!;
            ProcessInformation pi;
            fixed (char* app = program, line = command, block = env, dir = directory, desktop = Desktop)
            {
                var si = new StartupInfo { Size = sizeof(StartupInfo), Desktop = desktop };
                if (!CreateProcessAsUserW(token, app, line, &processSa, &threadSa, false, flags | CreateSuspended | CreateUnicodeEnvironment, block, dir, &si, &pi))
                    throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{program} ishga tushmadi");
            }
            var process = new KernelHandle(pi.Process);
            using var thread = new KernelHandle(pi.Thread);
            try
            {
                if (!AssignProcessToJobObject(job, process)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "jarayon Job'ga qo'shilmadi");
                beforeResume?.Invoke(pi.ProcessId);
                if (ResumeThread(thread) == uint.MaxValue) throw new Win32Exception(Marshal.GetLastPInvokeError(), "jarayon davom ettirilmadi");
            }
            catch
            {
                TerminateProcess(process, 1);
                process.Dispose();
                throw;
            }
            return new ChildProcess(process, job, pi.ProcessId, onDispose);
        }
        catch
        {
            job.Dispose();
            throw;
        }
    }

    // CreateEnvironmentBlock: token bilan — tizim + foydalanuvchi (`HKCU\Environment` ham), tokensiz — faqat tizim.
    private static unsafe IReadOnlyDictionary<string, string> Block(nint token)
    {
        if (!CreateEnvironmentBlock(out var env, token, false)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "muhit bloki yaratilmadi");
        try
        {
            var p = (char*)env;
            var n = 0;
            while (!(p[n] == '\0' && (n == 0 || p[n - 1] == '\0'))) n++;
            return EnvironmentFilter.ParseBlock(new string(p, 0, n + 1));
        }
        finally
        {
            DestroyEnvironmentBlock(env);
        }
    }

    // Known Folders (xizmat 64 bitli: ProgramFiles va ProgramFilesX64 bir xil). Biror qiymat aniqlanmasa UI ochilmaydi:
    // boshqariladigan muhit bilan ishga tushgandan ko'ra ishga tushmagani ma'qul.
    private static Dictionary<string, string> KnownFolders()
    {
        string Folder(Environment.SpecialFolder f) =>
            Environment.GetFolderPath(f) is { Length: > 0 } path ? path : throw new InvalidOperationException($"{f} aniqlanmadi");
        var data = Folder(Environment.SpecialFolder.CommonApplicationData);
        var windows = Folder(Environment.SpecialFolder.Windows);
        var files = Folder(Environment.SpecialFolder.ProgramFiles);
        var common = Folder(Environment.SpecialFolder.CommonProgramFiles);
        return new()
        {
            ["ProgramData"] = data, ["ALLUSERSPROFILE"] = data,
            ["SystemRoot"] = windows, ["windir"] = windows,
            ["ProgramFiles"] = files, ["ProgramW6432"] = files,
            ["CommonProgramFiles"] = common, ["CommonProgramW6432"] = common,
        };
    }

    internal static unsafe KernelHandle NewJob()
    {
        var job = new KernelHandle(CreateJobObjectW(0, null));
        if (job.IsInvalid) throw new Win32Exception(Marshal.GetLastPInvokeError(), "Job yaratilmadi");
        var info = new JobExtendedLimit { Basic = new JobBasicLimit { LimitFlags = KillOnJobClose } };
        if (!SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, &info, (uint)sizeof(JobExtendedLimit)))
        {
            var error = Marshal.GetLastPInvokeError();
            job.Dispose();
            throw new Win32Exception(error, "Job cheklovi o'rnatilmadi");
        }
        return job;
    }

    private sealed class UiSession(SessionLauncher launcher, Session session, StudentPipeServer pipe) : IUiSession
    {
        // PID jarayon dastagi yopilguncha boshqa jarayonga berilmaydi; dastak yopilganda quvur uni kutmaydi.
        // Quvur nomi tasodifiy, UI uni faqat buyruq qatoridan biladi.
        public IChildProcess Launch() => launcher.Start(session, $"--pipe {pipe.Name}", pid => pipe.ExpectedPid = pid, () => pipe.ExpectedPid = 0);

        public void Dispose() => pipe.Dispose();
    }

    private sealed class ChildProcess(KernelHandle process, KernelHandle job, int id, Action? onDispose) : IChildProcess
    {
        public int Id => id;
        public bool HasExited => WaitForSingleObject(process, 0) == 0;
        public int ExitCode => GetExitCodeProcess(process, out var code) ? (int)code : -1;

        public void Kill()
        {
            if (!TerminateProcess(process, 1) && !HasExited) throw new Win32Exception(Marshal.GetLastPInvokeError(), "UI to'xtatilmadi");
        }

        // Job yopilganda ichidagi hamma jarayon o'ladi (KILL_ON_JOB_CLOSE).
        public void Dispose()
        {
            onDispose?.Invoke();
            job.Dispose();
            process.Dispose();
        }
    }

    private struct SecurityAttributes
    {
        public int Length;
        public nint Descriptor;
        public int Inherit;
    }

    private unsafe struct StartupInfo
    {
        public int Size;
        public char* Reserved;
        public char* Desktop;
        public char* Title;
        public int X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public short ShowWindow, Reserved2Size;
        public nint Reserved2, StdInput, StdOutput, StdError;
    }

    private struct ProcessInformation
    {
        public nint Process;
        public nint Thread;
        public int ProcessId;
        public int ThreadId;
    }

    private struct JobBasicLimit
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public nuint MinimumWorkingSetSize;
        public nuint MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    private struct JobExtendedLimit
    {
        public JobBasicLimit Basic;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool OpenProcessToken(nint process, uint access, out nint token);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DuplicateTokenEx(KernelHandle token, uint access, nint attributes, int level, int type, out nint duplicate);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool SetTokenInformation(KernelHandle token, int infoClass, void* info, uint length);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CreateProcessAsUserW(KernelHandle token, char* application, char* commandLine, SecurityAttributes* process,
        SecurityAttributes* thread, [MarshalAs(UnmanagedType.Bool)] bool inheritHandles, uint flags, void* environment, char* directory,
        StartupInfo* startup, ProcessInformation* information);

    [LibraryImport("userenv.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CreateEnvironmentBlock(out nint environment, nint token, [MarshalAs(UnmanagedType.Bool)] bool inherit);

    [LibraryImport("userenv.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DestroyEnvironmentBlock(nint environment);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint CreateJobObjectW(nint attributes, string? name);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool SetInformationJobObject(KernelHandle job, int infoClass, void* info, uint length);

    // `Process.SafeHandle` uchun (`FixedProcess`).
    internal static bool Assign(KernelHandle job, SafeHandle process) => AssignProcessToJobObject(job, process);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool AssignProcessToJobObject(KernelHandle job, SafeHandle process);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial uint ResumeThread(KernelHandle thread);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TerminateProcess(KernelHandle process, uint exitCode);

    [LibraryImport("kernel32.dll")]
    private static partial uint WaitForSingleObject(KernelHandle handle, uint milliseconds);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetExitCodeProcess(KernelHandle process, out uint exitCode);
}
