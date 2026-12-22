using System.ComponentModel;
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
    public bool IsLocalSystem() => ProcessSecurity.IsLocalSystem();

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

    private string? _note;

    public IReadOnlyList<(string Name, Func<Task> Restore)> Steps()
    {
        // Ishonchsiz `helper` (o'quvchi yoki texnik oldindan yaratgan): undagi jurnalga hech qachon ishonilmaydi, lekin u o'chirishni
        // ham to'smaydi.
        if (Directory.Exists(helperDirectory) && !Trusted(helperDirectory)) SetAside();
        // Ishonchli katalog yo'q — jurnal ham yo'q: faqat jurnalsiz qolgan MDM yozuvlari tekshiriladi, bridge fayllari xizmat
        // papkasida (unga faqat administrator yozadi).
        var directory = Directory.Exists(helperDirectory) && Trusted(helperDirectory) ? helperDirectory : AppContext.BaseDirectory;
        return Uninstall.Steps(directory, new RegistryPolicy(), new UserHives(), KeyboardFilter.Windows(), new BrowserRegistry(),
            new AppLockerBridge(directory, default), new DeviceClock(), message => Report(message, false));
    }

    private static bool Trusted(string directory)
    {
        try { return DataDir.IsTrusted(directory); }
        catch (Win32Exception) { return false; }
    }

    private void SetAside()
    {
        try
        {
            var aside = DataDir.MoveAside(helperDirectory);
            _note = $"ogohlantirish: {helperDirectory} ishonchsiz edi va chetga olindi ({aside ?? "bo'sh edi, o'chirildi"}): undagi jurnallar " +
                "ishlatilmadi. Unda jurnal bo'lgan bo'lsa, cheklovlar qolgan bo'lishi mumkin.";
            // Natija fayli uchun yangisi (ota katalog ishonchli bo'lsagina).
            try { DataDir.EnsureProtected(helperDirectory); }
            catch (Exception e) when (e is UnauthorizedAccessException or Win32Exception) { }
        }
        catch (Win32Exception e)
        {
            _note = $"ogohlantirish: ishonchsiz {helperDirectory} chetga olinmadi ({e.Message}): undagi jurnallar ishlatilmadi.";
        }
        Report(_note, true);
    }

    // Faqat himoyalangan katalogga: boshqa joyga SYSTEM nomidan yozilmaydi.
    public void WriteResult(string text)
    {
        if (Directory.Exists(helperDirectory) && Trusted(helperDirectory))
            File.WriteAllText(Path.Combine(helperDirectory, "uninstall-result.txt"), $"{DateTimeOffset.Now:O}\n{text}\n{_note}\n");
    }

    public void Report(string message, bool failed)
    {
        (failed ? Console.Error : Console.Out).WriteLine(message);
        // MSI amalining chiqishi ko'rinmaydi: sabab Application jurnalida ham qoladi.
        try { System.Diagnostics.EventLog.WriteEntry(serviceName, message, failed ? EventLogEntryType.Error : EventLogEntryType.Information); }
        catch (Exception) { }
    }
}
