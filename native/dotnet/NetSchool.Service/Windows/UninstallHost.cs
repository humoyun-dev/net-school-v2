using System.Diagnostics;
using System.Runtime.Versioning;
using System.ServiceProcess;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// `IUninstallHost` ning Windows realizatsiyasi. MSI uni o'chirishda SYSTEM nomidan chaqiradi.
[SupportedOSPlatform("windows")]
internal sealed class UninstallHost(string serviceName, string helperDirectory) : IUninstallHost
{
    public bool? HelperRegistered() => new LegacyStack().HelperRegistered();

    public void StopService()
    {
        if (!Scm.Exists(serviceName)) return;
        using var service = new ServiceController(serviceName);
        if (service.Status == ServiceControllerStatus.Stopped) return;
        if (service.Status != ServiceControllerStatus.StopPending) service.Stop();
        service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(60));
    }

    public void StartService()
    {
        if (!Scm.Exists(serviceName)) return;
        using var service = new ServiceController(serviceName);
        if (service.Status == ServiceControllerStatus.Stopped) service.Start();
    }

    public IReadOnlyList<(string Name, Func<Task> Restore)> Steps()
    {
        var appLocker = new AppLockerBridge(helperDirectory, default);
        // Katalog yo'q: bu kompyuterda hech narsa qo'llanmagan. Faqat jurnalsiz qolgan MDM yozuvlari tekshiriladi.
        if (!Directory.Exists(helperDirectory))
        {
            if (appLocker.PolicyFiles() == 0) return [];
            DataDir.EnsureProtected(helperDirectory);
        }
        // Ishonchsiz katalogdagi jurnal SYSTEM nomidan bajarilmaydi va jimgina chetga ham olinmaydi (cheklov qolib ketardi).
        else if (!DataDir.IsTrusted(helperDirectory))
            throw new UnauthorizedAccessException($"{helperDirectory} ishonchsiz (egasi Administrators/SYSTEM emas): undagi jurnallar ishlatilmadi");
        return Uninstall.Steps(helperDirectory, new RegistryPolicy(), new UserHives(), KeyboardFilter.Windows(), new BrowserRegistry(), appLocker,
            new DeviceClock(), message => Report(message, false));
    }

    // Faqat himoyalangan katalogga: boshqa joyga SYSTEM nomidan yozilmaydi.
    public void WriteResult(string text)
    {
        if (Directory.Exists(helperDirectory) && DataDir.IsTrusted(helperDirectory))
            File.WriteAllText(Path.Combine(helperDirectory, "uninstall-result.txt"), $"{DateTimeOffset.Now:O}\n{text}\n");
    }

    public void Report(string message, bool failed)
    {
        (failed ? Console.Error : Console.Out).WriteLine(message);
        // MSI amalining chiqishi ko'rinmaydi: sabab Application jurnalida ham qoladi.
        try { System.Diagnostics.EventLog.WriteEntry(serviceName, message, failed ? EventLogEntryType.Error : EventLogEntryType.Information); }
        catch (Exception) { }
    }
}
