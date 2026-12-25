using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.ServiceProcess;
using Microsoft.Win32;
using NetSchool.Device;

namespace NetSchool.Service;

// `ISetupSystem` ning Windows realizatsiyasi. Dasturlar mutlaq yo'lda, qat'iy argumentlar bilan, shell'siz.
[SupportedOSPlatform("windows")]
internal sealed partial class SetupSystem(string serviceName, string dataRoot) : ISetupSystem
{
    private static readonly TimeSpan ToolTimeout = TimeSpan.FromMinutes(5), StopWait = TimeSpan.FromSeconds(60), StartWait = TimeSpan.FromSeconds(30);
    private static string System32 => Environment.GetFolderPath(Environment.SpecialFolder.System);

    public bool IsAdmin() => ProcessSecurity.IsAdministrator();

    public bool LegacyStackPresent() => new LegacyStack().Present() != false;

    private const string LegacyService = "NetSchoolHelper";

    private CutoverHost Legacy() => new(LegacyService, dataRoot, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NetSchool"),
        new DeviceClock(), Console.Error.WriteLine);

    public bool LegacyEnrollmentUsable() => DataDir.IsTrusted(dataRoot) && Legacy() is var host && host.HasIdentity() && host.ProfileUsable();

    private string Pending => dataRoot + ".enroll";

    public EnrollmentStore PendingStore()
    {
        DataDir.EnsureRoot(Pending);
        return new(Path.Combine(Pending, "companion"), Path.Combine(Pending, "helper"), path => DataDir.EnsureProtected(path));
    }

    public void DropPendingStore() => Directory.Delete(Pending, true);

    // `Cutover` qadamlari, faqat kutishsiz: administrator buyurdi va hub allaqachon tekshirilgan.
    public async Task RemoveLegacyAsync()
    {
        // Yangi xizmat bir vaqtda o'zining o'tishini boshlamasin; `EnsureServiceAsync` uni qayta yoqadi.
        using (var service = new ServiceController(serviceName))
            if (service.Status != ServiceControllerStatus.Stopped)
            {
                if (service.Status != ServiceControllerStatus.StopPending) service.Stop();
                service.WaitForStatus(ServiceControllerStatus.Stopped, StopWait);
            }
        var host = Legacy();
        try
        {
            if (Scm.Exists(LegacyService))
            {
                host.DisableHelper();
                for (var waited = 0; !host.StopHelper() && waited < 60; waited++) await Task.Delay(1_000);
                host.KillLegacyProcesses();
                host.DeleteHelper();
            }
            foreach (var (name, run) in host.Cleanup())
                try { run(); }
                catch (Exception e) { Console.Error.WriteLine($"ogohlantirish: {name}: {e.Message}"); }
            host.RemoveLegacy();
        }
        catch
        {
            // Yarmida to'xtasa qolganini xizmatning o'z o'tishi yakunlaydi.
            try { await EnsureServiceAsync(restart: false); }
            catch (Exception e) { Console.Error.WriteLine($"ogohlantirish: xizmat qayta yoqilmadi: {e.Message}"); }
            throw;
        }
    }

    public (bool Changed, string? Problem) UseRecordingDrive(string drive)
    {
        if (DataDir.EnsureProtected(Path.Combine(dataRoot, "service")) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
        // Yuboruvchi faqat tanlangan diskni o'qiydi: ikkinchisida qolgan bo'laklar hubga yetmay o'chib ketardi.
        if (RecordingDirs.UnsentOutside(drive) is { } spool)
            return (false, $"{spool} da hubga hali yuborilmagan yozuv bor: disk almashtirilmadi, yozuv yuborilgach Setup'ni qayta oching");
        var changed = RecordingDirs.Choice() != drive;
        var repaired = false;
        var problem = drive == "D" ? RecordingDirs.PrepareD(out repaired) : null;
        File.WriteAllText(RecordingDirs.ChoiceFile, drive);
        return (changed || repaired, problem);
    }

    public void SecureDataRoot()
    {
        if (DataDir.EnsureRoot(dataRoot) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
    }

    // Registrda ikki nom turadi: Windows qayta yongach ishlaydigani va hozirgisi.
    private static string? ComputerName(string key)
    {
        using var names = Registry.LocalMachine.OpenSubKey($@"SYSTEM\CurrentControlSet\Control\ComputerName\{key}");
        return names?.GetValue("ComputerName") as string;
    }

    public string? PendingName() => ComputerName("ComputerName") is { } next && ComputerName("ActiveComputerName") is { } now &&
        !next.Equals(now, StringComparison.OrdinalIgnoreCase) ? next : null;

    public void RenameComputer(string name)
    {
        if (name.Equals(ComputerName("ComputerName"), StringComparison.OrdinalIgnoreCase)) return;
        if (AppLockerBridge.IsDomainJoined()) throw new InvalidOperationException("kompyuter domenga ulangan, nomini domen administratori o'zgartiradi (hozirgi nomini yozing)");
        if (!SetComputerNameExW(5 /* ComputerNamePhysicalDnsHostname */, name)) throw new Win32Exception();
    }

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetComputerNameExW(int type, string name);

    // Xizmat papkasi `%ProgramFiles%` ostida: faqat administrator yozadi va dastur taqiqi uni bloklamaydi.
    public string StagingRoot => AppContext.BaseDirectory;

    public async Task TrustCaAsync(string pem)
    {
        var file = Path.Combine(StagingRoot, $"hub-ca-{Guid.NewGuid():N}.pem");
        File.WriteAllText(file, pem);
        try { await RunAsync(Path.Combine(System32, "certutil.exe"), ["-addstore", "-f", "Root", file]); }
        finally { File.Delete(file); }
    }

    // MSI xizmatni qayd etadi (B04: LocalService, qo'lda). Takror chaqirilsa ham xavfsiz; `restart` bo'lmasa ishlayotgan
    // xizmat to'xtatilmaydi (dars o'rtasida uzilmasin).
    public async Task EnsureServiceAsync(bool restart)
    {
        if (!Scm.Exists(serviceName)) throw new InvalidOperationException($"{serviceName} qayd etilmagan: avval talaba MSI o'rnatilsin");
        using var service = new ServiceController(serviceName);
        // Avval to'xtatiladi: keyingi qadam yiqilsa ham qayta urinish (restart'siz) eski identitetli jarayonni qoldirmaydi.
        if (restart && service.Status != ServiceControllerStatus.Stopped)
        {
            if (service.Status != ServiceControllerStatus.StopPending) service.Stop();
            service.WaitForStatus(ServiceControllerStatus.Stopped, StopWait);
        }
        foreach (var command in ProcessSecurity.ServiceCommands(serviceName)) await RunAsync(Path.Combine(System32, "sc.exe"), command);
        service.Refresh();
        if (service.Status == ServiceControllerStatus.Running) return;
        if (service.Status != ServiceControllerStatus.StartPending) service.Start();
        service.WaitForStatus(ServiceControllerStatus.Running, StartWait);
    }

    public bool MeshAgentInstalled() => Scm.Exists("Mesh Agent");

    private static string MeshAgentRoot => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Mesh Agent");

    public string[]? MeshAgentIdentity()
    {
        try
        {
            foreach (var file in Directory.GetFiles(MeshAgentRoot, "*.msh"))
            {
                var lines = File.ReadAllLines(file);
                // Hub har bino uchun `NetSchool — <bino>` guruhini ochadi; boshqa guruh — begona agent.
                if (lines.Any(line => line.StartsWith("MeshName=NetSchool ", StringComparison.Ordinal)) &&
                    lines.Where(line => line.StartsWith("ServerID=", StringComparison.Ordinal) || line.StartsWith("MeshID=", StringComparison.Ordinal))
                        .Select(line => line.Trim()).ToArray() is { Length: 2 } identity)
                    return identity;
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return null;
    }

    public string MeshStateFile
    {
        get
        {
            var service = Path.Combine(dataRoot, "service");
            if (DataDir.EnsureProtected(service) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
            return Path.Combine(service, "meshagent-state");
        }
    }

    public async Task InstallMeshAgentAsync(string path)
    {
        if (MeshAgentInstalled())
        {
            using var limit = new CancellationTokenSource(ToolTimeout);
            await MsiInstaller.ExitCodeAsync(Path.Combine(MeshAgentRoot, "MeshAgent.exe"), ["-fulluninstall"], limit.Token);
            for (var waited = 0; MeshAgentInstalled(); waited++)
            {
                if (waited == 30) throw new IOException("eski Mesh Agent olib tashlanmadi");
                await Task.Delay(1_000);
            }
        }
        await RunAsync(path, ["-fullinstall"]);
    }

    public Task DelayAsync(TimeSpan delay) => Task.Delay(delay);

    private static async Task RunAsync(string program, string[] arguments)
    {
        using var limit = new CancellationTokenSource(ToolTimeout);
        var code = await MsiInstaller.ExitCodeAsync(program, arguments, limit.Token);
        if (code != 0) throw new IOException($"{Path.GetFileName(program)} {code} kodi bilan tugadi");
    }
}
