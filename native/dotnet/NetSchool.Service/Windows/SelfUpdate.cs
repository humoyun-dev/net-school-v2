using System.ComponentModel;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// `IUpdateHost`: MSI bazasini o'qish va drayverni Task Scheduler'ga topshirish. Faqat `powershell.exe` (mutlaq yo'l) va
// o'zgarmas matn; hubdan kelgan hech narsa buyruqqa qo'shilmaydi.
[SupportedOSPlatform("windows")]
internal sealed partial class UpdateHost(string directory) : IUpdateHost
{
    // Vazifa: hozir va har yonishda, SYSTEM, batareyada ham. Drayver tugagach o'zini o'chiradi.
    internal const string RegisterScript = """
        $ErrorActionPreference = 'Stop'
        $driver = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NetSchool\service\update\driver.ps1'
        $code = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([IO.File]::ReadAllText($driver)))
        $shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
        $action = New-ScheduledTaskAction -Execute $shell -Argument "-NoProfile -NonInteractive -EncodedCommand $code"
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
        Register-ScheduledTask -TaskName 'NetSchoolUpdate' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName 'NetSchoolUpdate'
        """;

    // Kalit va raqam yig'ishda qo'yiladi (`-p:UpdatePublicKey`, `-p:UpdateSequence`); bo'sh yoki buzuq bo'lsa yangilanish o'chiq.
    public static SelfUpdate Create(Assembly build, string directory, IClock clock, Action prepare, Action<string> log)
    {
        string Metadata(string name) => build.GetCustomAttributes<AssemblyMetadataAttribute>().SingleOrDefault(a => a.Key == name)?.Value ?? "";
        var key = new byte[32];
        var valid = Convert.TryFromBase64String(Metadata("UpdatePublicKey"), key, out var length) && length == key.Length;
        _ = long.TryParse(Metadata("UpdateSequence"), NumberStyles.None, CultureInfo.InvariantCulture, out var sequence);
        return new(directory, valid ? key : null, sequence, RuntimeInformation.OSArchitecture == Architecture.Arm64 ? "arm64" : "amd64",
            new UpdateHost(directory), clock, prepare, log);
    }

    public async Task LaunchAsync()
    {
        // Katalog faqat SYSTEM/Administrators (chaqiruvchi tayyorlagan).
        File.WriteAllText(Path.Combine(directory, "driver.ps1"), SelfUpdate.DriverScript());
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        await FixedProcess.RunAsync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(RegisterScript))],
            TimeSpan.FromMinutes(2), default);
    }

    public PackageFacts Probe(string msi)
    {
        Check(MsiOpenDatabaseW(msi, 0 /* MSIDBOPEN_READONLY */, out var database));
        try
        {
            var upgrade = Property(database, "UpgradeCode") ?? "";
            var allUsers = Property(database, "ALLUSERS");
            _ = long.TryParse(Property(database, "NETSCHOOLSEQUENCE"), NumberStyles.None, CultureInfo.InvariantCulture, out var sequence);
            return new(upgrade, allUsers == "1", sequence);
        }
        finally { MsiCloseHandle(database); }
    }

    // `name` shu fayldagi qat'iy satr: SQL'ga tashqi matn qo'shilmaydi.
    private static unsafe string? Property(uint database, string name)
    {
        Check(MsiDatabaseOpenViewW(database, $"SELECT `Value` FROM `Property` WHERE `Property`='{name}'", out var view));
        try
        {
            Check(MsiViewExecute(view, 0));
            var result = MsiViewFetch(view, out var record);
            if (result == 259 /* ERROR_NO_MORE_ITEMS */) return null;
            Check(result);
            try
            {
                var buffer = stackalloc char[256];
                uint length = 256;
                Check(MsiRecordGetStringW(record, 1, buffer, ref length));
                return new string(buffer, 0, (int)length);
            }
            finally { MsiCloseHandle(record); }
        }
        finally { MsiCloseHandle(view); }
    }

    private static void Check(uint result)
    {
        if (result != 0) throw new Win32Exception((int)result, $"Windows Installer kodi: {result}");
    }

    [LibraryImport("msi.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial uint MsiOpenDatabaseW(string path, nint persist, out uint database);
    [LibraryImport("msi.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial uint MsiDatabaseOpenViewW(uint database, string query, out uint view);
    [LibraryImport("msi.dll")]
    private static partial uint MsiViewExecute(uint view, uint record);
    [LibraryImport("msi.dll")]
    private static partial uint MsiViewFetch(uint view, out uint record);
    [LibraryImport("msi.dll")]
    private static unsafe partial uint MsiRecordGetStringW(uint record, uint field, char* value, ref uint length);
    [LibraryImport("msi.dll")]
    private static partial uint MsiCloseHandle(uint handle);
}
