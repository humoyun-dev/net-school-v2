using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.ServiceProcess;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// `IUninstallHost` ning Windows realizatsiyasi. MSI uni o'chirishda SYSTEM nomidan chaqiradi.
[SupportedOSPlatform("windows")]
internal sealed class UninstallHost(string serviceName, string helperDirectory, Func<string, bool>? trusted = null, Func<Task>? removeTask = null) : IUninstallHost
{
    private readonly Func<Task>? _removeTask = removeTask;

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
        if (Directory.Exists(helperDirectory))
        {
            // Ota katalog ishonchli bo'lmasa (masalan, o'quvchi `NetSchool` ni boshqa joyga junction qilgan) `helper` ga umuman
            // tegilmaydi: SYSTEM nomidan qayta nomlash, o'chirish yoki egalash boshqa katalogga tushardi.
            if (!Trusted(Parent))
                Warn($"{Parent} ishonchsiz yoki havola: {helperDirectory} ga tegilmadi, undagi jurnallar ishlatilmadi.");
            // Ishonchsiz `helper` (o'quvchi yoki texnik oldindan yaratgan): jurnaliga ishonilmaydi, lekin o'chirishni ham to'smaydi.
            else if (!Trusted(helperDirectory)) SetAside();
        }
        // Ishonchli katalog yo'q — jurnal ham yo'q: faqat jurnalsiz qolgan MDM yozuvlari tekshiriladi, bridge fayllari xizmat
        // papkasida (unga faqat administrator yozadi).
        var directory = Usable() ? helperDirectory : AppContext.BaseDirectory;
        var update = Path.Combine(Parent, "service", "update");
        return
        [
            // Birinchi: qaytarish davomida drayver N−1 ni qayta o'rnatib yubormasin.
            ("o'zini yangilash", () => UpdateCleanup.RunAsync(update, path => Trusted(Parent) && Trusted(Path.GetDirectoryName(path)!) && Trusted(path),
                _removeTask ?? UpdateHost.RemoveTaskAsync, message => Report(message, true))),
            .. Uninstall.Steps(directory, new RegistryPolicy(), new UserHives(), KeyboardFilter.Windows(), new BrowserRegistry(),
                new AppLockerBridge(directory, default), new DeviceClock(), message => Report(message, false)),
        ];
    }

    private string Parent => Path.GetDirectoryName(helperDirectory)!;

    // `helper` faqat o'zi ham, ota katalogi ham ishonchli bo'lsa o'qiladi va yoziladi.
    private bool Usable() => Trusted(Parent) && Directory.Exists(helperDirectory) && Trusted(helperDirectory);

    private bool Trusted(string directory)
    {
        try { return trusted?.Invoke(directory) ?? DataDir.IsTrusted(directory); }
        catch (Win32Exception) { return false; }
    }

    private void SetAside()
    {
        try
        {
            var aside = DataDir.MoveAside(helperDirectory);
            Warn($"{helperDirectory} ishonchsiz edi va chetga olindi ({aside ?? "bo'sh edi, o'chirildi"}): undagi jurnallar ishlatilmadi.");
            // Natija fayli uchun yangisi (ota katalog yuqorida tekshirilgan).
            try { DataDir.EnsureProtected(helperDirectory); }
            catch (Exception e) when (e is UnauthorizedAccessException or Win32Exception) { }
        }
        catch (Win32Exception e)
        {
            Warn($"ishonchsiz {helperDirectory} chetga olinmadi ({e.Message}): undagi jurnallar ishlatilmadi.");
        }
    }

    private void Warn(string message)
    {
        _note = $"ogohlantirish: {message} Unda jurnal bo'lgan bo'lsa, cheklovlar qolgan bo'lishi mumkin.";
        Report(_note, true);
    }

    // Faqat himoyalangan katalogga: boshqa joyga SYSTEM nomidan yozilmaydi.
    public void WriteResult(string text)
    {
        if (Usable())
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
