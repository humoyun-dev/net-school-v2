using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using NetSchool.Setup.Preflight;

namespace NetSchool.Setup;

internal sealed record StudentMachine(ProfileInspection Profile, bool HelperPresent, bool MeshAgentPresent)
{
    internal string Status => $"Companion profili: {(Profile.State == ProfileState.Installed ? "mavjud" : "toza")}. " +
        $"NetSchoolHelper: {Presence(HelperPresent)}. Mesh Agent: {Presence(MeshAgentPresent)}.";

    private static string Presence(bool found) => found ? "qayd etilgan" : "topilmadi";

    internal static StudentMachine Inspect()
    {
        var profile = CompanionProfile.InspectWindowsMachine();
        if (profile.State == ProfileState.Blocked)
            throw new InvalidDataException("Mavjud Companion profilini tasdiqlab bo‘lmadi. Administrator tekshirishi kerak.");
        using var manager = Connect();
        return new(profile, Registered(manager, "NetSchoolHelper"), Registered(manager, "Mesh Agent"));
    }

    internal void RequireUnchanged()
    {
        if (Inspect() != this)
            throw new InvalidDataException("Companion profili yoki mavjud xizmatlar qaydi o‘zgargan. Administrator tekshirishi kerak.");
    }

    private const uint QueryConfig = 1, QueryStatus = 4;

    private static ServiceHandle Connect()
    {
        var handle = OpenSCManagerW(null, null, 1); // SC_MANAGER_CONNECT, mahalliy SCM
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }

    private static bool Registered(ServiceHandle manager, string name)
    {
        using var handle = OpenServiceW(manager, name, QueryStatus);
        if (!handle.IsInvalid) return true;
        int error = Marshal.GetLastWin32Error();
        if (error == 1060) return false; // ERROR_SERVICE_DOES_NOT_EXIST
        throw new Win32Exception(error, $"{name} xizmatining qaydini o‘qib bo‘lmadi ({error}).");
    }

    internal static unsafe void CheckInstalledService()
    {
        using var manager = Connect();
        using var service = OpenServiceW(manager, "NetSchoolStudent", QueryConfig);
        if (service.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        // QueryServiceConfigW hujjatidagi eng katta bufer 8 KiB.
        byte* buffer = stackalloc byte[8192];
        if (!QueryServiceConfigW(service, buffer, 8192, out _))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        var config = (ServiceConfig*)buffer;
        string? command = Marshal.PtrToStringUni(config->BinaryPath);
        string? account = Marshal.PtrToStringUni(config->Account);
        string prefix = "\"" + Path.Combine(PackageRole.InstallRoot, "Service", "NetSchool.Service.exe") + "\" ";
        if (config->Type != 0x10 || config->Start != 3 ||
            !(string.Equals(account, @"NT AUTHORITY\LocalService", StringComparison.OrdinalIgnoreCase) ||
              string.Equals(account, @"NT AUTHORITY\LOCAL SERVICE", StringComparison.OrdinalIgnoreCase)) ||
            command == null || !command.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
            command[prefix.Length..] != "--student-service")
            throw new InvalidDataException("NetSchoolStudent xizmatining hisobi, turi, ishga tushish rejimi yoki yo‘li mos kelmadi.");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceConfig
    {
        public uint Type, Start, ErrorControl;
        public nint BinaryPath, LoadOrderGroup;
        public uint Tag;
        public nint Dependencies, Account, DisplayName;
    }

    private sealed class ServiceHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public ServiceHandle() : base(true) { }
        protected override bool ReleaseHandle() => CloseServiceHandle(handle);
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern ServiceHandle OpenSCManagerW(string? machine, string? database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern ServiceHandle OpenServiceW(ServiceHandle manager, string name, uint access);
    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern unsafe bool QueryServiceConfigW(ServiceHandle service, byte* buffer, uint size, out uint needed);
    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern bool CloseServiceHandle(nint service);
}
