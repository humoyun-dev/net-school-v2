using System.ComponentModel;
using System.Runtime.Versioning;
using System.ServiceProcess;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go `meshwatch`: MeshAgent xizmati (MeshCentral standart nomi: `agentCustomization.serviceName` berilmagan). SCM chaqiruvlari
// sekin bo'lishi mumkin, shuning uchun fonda.
[SupportedOSPlatform("windows")]
internal sealed class MeshWatch(string name = MeshWatch.ServiceName) : IMeshService
{
    public const string ServiceName = "Mesh Agent";
    private const int AlreadyRunning = 1056, NotActive = 1062;

    public Task<string> CheckAsync() => Task.Run(Check);

    public Task RestartAsync() => Task.Run(() =>
    {
        using var service = new ServiceController(name);
        try { service.Stop(stopDependentServices: false); }
        catch (InvalidOperationException e) when (e.InnerException is Win32Exception { NativeErrorCode: NotActive }) { }
    });

    private string Check()
    {
        using var service = new ServiceController(name);
        switch (service.Status)
        {
            case ServiceControllerStatus.Running or ServiceControllerStatus.StartPending or ServiceControllerStatus.ContinuePending:
                return "running";
            case ServiceControllerStatus.Stopped:
                try { service.Start(); }
                catch (InvalidOperationException e) when (e.InnerException is Win32Exception { NativeErrorCode: AlreadyRunning }) { }
                return "restarted";
            default:
                // StopPending yoki Paused: to'xtash tugagach keyingi tekshiruv ishga tushiradi.
                return "stopped";
        }
    }
}
