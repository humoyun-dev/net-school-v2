using System.Runtime.Versioning;
using System.ServiceProcess;
using NetSchool.Device;

namespace NetSchool.Service;

// `ISetupSystem` ning Windows realizatsiyasi. Dasturlar mutlaq yo'lda, qat'iy argumentlar bilan, shell'siz.
[SupportedOSPlatform("windows")]
internal sealed class SetupSystem(string serviceName, string dataRoot) : ISetupSystem
{
    private static readonly TimeSpan ToolTimeout = TimeSpan.FromMinutes(5), StopWait = TimeSpan.FromSeconds(60), StartWait = TimeSpan.FromSeconds(30);
    private static string System32 => Environment.GetFolderPath(Environment.SpecialFolder.System);

    public bool IsAdmin() => ProcessSecurity.IsAdministrator();

    public bool LegacyStackPresent() => new LegacyStack().Present() != false;

    public void SecureDataRoot()
    {
        if (DataDir.EnsureRoot(dataRoot) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
    }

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

    // TODO(real PC): xizmat nomi ("Mesh Agent") va `-fullinstall` haqiqiy Windows'da tasdiqlanadi (runbook).
    public bool MeshAgentInstalled() => Scm.Exists("Mesh Agent");

    public Task InstallMeshAgentAsync(string path) => RunAsync(path, ["-fullinstall"]);

    public Task DelayAsync(TimeSpan delay) => Task.Delay(delay);

    private static async Task RunAsync(string program, string[] arguments)
    {
        using var limit = new CancellationTokenSource(ToolTimeout);
        var code = await MsiInstaller.ExitCodeAsync(program, arguments, limit.Token);
        if (code != 0) throw new IOException($"{Path.GetFileName(program)} {code} kodi bilan tugadi");
    }
}
