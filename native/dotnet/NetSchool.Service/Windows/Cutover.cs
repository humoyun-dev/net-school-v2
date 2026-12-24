using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.ServiceProcess;
using Microsoft.Win32;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go helper + Electron'dan o'tishning Windows qismi (sinovda soxta).
internal interface ICutoverHost
{
    // null: SCM so'rovi xato berdi.
    bool? HelperRegistered();
    // Electron autostart'i yoki `%ProgramFiles%\NetSchool` (Go va Electron fayllari) qolgan.
    bool Leftovers();
    // Helper katalogidagi device.json va helper.key o'qiladi: .NET boshqaruvni ola oladi.
    bool HasIdentity();
    // Companion profili yangi agentni to'smaydi: yo'q (ro'yxatdan o'tilmagan) yoki ishonchli va o'qiladi. Hech narsa yozilmaydi.
    bool ProfileUsable();
    // Sog'lom hub pinlangan CA bilan javob beradi (imzosiz healthz va lock-state).
    Task<bool> HubReachableAsync();
    // Windows Installer o'rnatish bajarmoqda (`Global\_MSIExecute`).
    bool InstallerBusy();
    bool HelperDisabled();
    void DisableHelper();
    // To'xtatish so'raladi; to'xtagan bo'lsa true.
    bool StopHelper();
    // `%ProgramFiles%\NetSchool` dagi jarayonlar (Go helper, guard, Electron).
    void KillLegacyProcesses();
    void DeleteHelper();
    // Bir marta: siyosat, profil va boshqa qoldiqlar.
    IReadOnlyList<(string Name, Action Run)> Cleanup();
    // Autostart, jarayonlar va fayllar. Takrorlash xavfsiz; yiqilsa istisno. Oxirgi qadam: fayllar qolsa o'tish keyingi
    // tekshiruvda (yoki ishga tushishda) davom etadi.
    void RemoveLegacy();
}

internal enum CutoverState { Done, Waiting, Blocked }

// O'tish (D08): shaxs va hub tekshiriladi -> Windows Installer tugashi kutiladi -> NetSchoolHelper disabled, to'xtatiladi,
// jarayonlari tugatiladi, qaydi olinadi -> qoldiqlar tozalanadi. Alohida holat saqlanmaydi: har qadam SCM va diskdagi
// izlardan qayta aniqlanadi, shuning uchun elektr uzilishidan keyin qaytadan boshlash xavfsiz. Shart bajarilmasa hech
// narsa o'zgartirilmaydi va eski stek boshqarishda davom etadi. Xizmat bu qadamlar tugamaguncha agent, UI va bloklashni
// ishga tushirmaydi (`StudentService`).
internal sealed class Cutover(ICutoverHost host, IClock clock, Action<string> log)
{
    // msiexec tugagach: Go helper shu o'rnatishning (P2g) natijasini jurnalga yozishi va hubga yuborishi, Setup.exe esa
    // tekshiruvini tugatishi uchun.
    private const long GraceMs = 30_000;
    // Go `install`: shuncha vaqtda to'xtamagan xizmat jarayoni tugatiladi (u qoldirgan siyosat jurnaldan qaytariladi).
    private const long StopMs = 90_000;
    private long? _idleSince, _stopSince;
    private string? _noted;
    private bool _cleaned;

    public async Task<CutoverState> StepAsync()
    {
        try { return await NextAsync(); }
        catch (Exception e)
        {
            Note($"o'tish qadami bajarilmadi, qayta urinadi: {e.Message}");
            return CutoverState.Blocked;
        }
    }

    private async Task<CutoverState> NextAsync()
    {
        if (host.HelperRegistered() is not { } registered) return CutoverState.Waiting;
        if (!registered && !host.Leftovers()) return CutoverState.Done;
        if (!host.HasIdentity())
        {
            Note("o'tish boshlanmadi: helper katalogida device.json yoki helper.key o'qilmadi, eski stek qoladi");
            // Go helper yo'q (faqat Electron): kutiladigan narsa yo'q, unga tegilmaydi.
            return registered ? CutoverState.Blocked : CutoverState.Done;
        }
        // Yangi agent ishga tusha olmaydigan profil bilan eski mijoz olib tashlanmaydi. Disabled: oldingi urinish bu
        // tekshiruvdan o'tgan, Go helper endi boshqarmaydi va o'tish yakunlanishi kerak.
        if ((!registered || !host.HelperDisabled()) && !host.ProfileUsable())
        {
            Note("o'tish boshlanmadi: companion profili yaroqsiz, eski stek qoladi; qurilmani qayta ro'yxatdan o'tkazing");
            return CutoverState.Blocked;
        }
        if (host.InstallerBusy())
        {
            // Cheksiz kutish (yoki mutex ochilmasligi) jim qolmasin.
            Note("o'tish kutmoqda: Windows Installer band");
            _idleSince = null;
            return CutoverState.Waiting;
        }
        if (registered)
        {
            if (clock.MonotonicMs - (_idleSince ??= clock.MonotonicMs) < GraceMs) return CutoverState.Waiting;
            // Disabled: oldingi urinish shu yergacha kelgan, Go helper endi boshqarmaydi, shuning uchun hub kutilmaydi.
            if (!host.HelperDisabled())
            {
                if (!await host.HubReachableAsync())
                {
                    Note("o'tish kutmoqda: sog'lom hub javobi olinmadi, Go helper boshqarishda davom etadi");
                    return CutoverState.Blocked;
                }
                host.DisableHelper();
            }
            if (!host.StopHelper())
            {
                if (clock.MonotonicMs - (_stopSince ??= clock.MonotonicMs) >= StopMs) host.KillLegacyProcesses();
                return CutoverState.Waiting;
            }
            // SCM "Stopped" deyishi yetmaydi: guard va Companion jarayonlari ham tugashi kerak.
            host.KillLegacyProcesses();
            host.DeleteHelper();
            log("NetSchoolHelper to'xtatildi va qaydi olib tashlandi");
            return CutoverState.Waiting;
        }
        // Faqat bir marta: keyin .NET bloklashni yuritadi va siyosat qaytarish uning qiymatlarini o'chirardi.
        if (!_cleaned)
            foreach (var (name, run) in host.Cleanup())
                try { run(); }
                catch (Exception e) { log($"o'tish, {name}: {e.Message}"); }
        _cleaned = true;
        // Companion exe qolsa o'quvchi uni ochib darvozani yopadi: o'chguncha har tekshiruvda qayta uriniladi.
        try { host.RemoveLegacy(); }
        catch (Exception e)
        {
            Note($"eski fayllar hali o'chmadi, qayta urinadi: {e.Message}");
            return CutoverState.Blocked;
        }
        log("Go helper va Electron'dan o'tish tugadi");
        return CutoverState.Done;
    }

    // Helper statusidagi belgi (`legacy-report.sql`, G to'lqinlari). Noma'lum bo'lsa null: kompyuter "toza" deb hisoblanmaydi.
    public static string? LegacyMarker(ICutoverHost host)
    {
        try
        {
            if (host.HelperRegistered() is not { } registered) return null;
            return registered || host.Leftovers() ? "legacy:found" : "legacy:none";
        }
        catch (Exception) { return null; }
    }

    private void Note(string message)
    {
        if (message != _noted) log(message);
        _noted = message;
    }
}

[SupportedOSPlatform("windows")]
internal sealed partial class CutoverHost(string helperService, string dataRoot, string legacyRoot, IClock clock, Action<string> log)
    : ICutoverHost
{
    private const string RunKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "NetSchool Companion";
    private const int ServiceMarkedForDelete = 1072;

    private string Helper => Path.Combine(dataRoot, "helper");

    // Go helper hali shu katalogda ishlayotgan bo'lishi mumkin: faqat tekshiriladi, ACL qo'yilmaydi va chetga olinmaydi.
    private HelperHub Hub() => new(Helper, () => DataDir.IsTrusted(dataRoot) && DataDir.IsTrusted(Helper), clock);

    public bool? HelperRegistered()
    {
        try { return Scm.Exists(helperService); }
        catch (Win32Exception) { return null; }
    }

    public bool Leftovers()
    {
        using var run = Registry.LocalMachine.OpenSubKey(RunKey);
        return run?.GetValue(RunValue) != null || Directory.Exists(legacyRoot);
    }

    public bool HasIdentity()
    {
        try
        {
            using var hub = Hub();
            hub.Identity();
            return true;
        }
        catch (Exception e)
        {
            log($"helper shaxsi o'qilmadi: {e.Message}");
            return false;
        }
    }

    public bool ProfileUsable() => ProfileUsable(Path.Combine(dataRoot, "companion"), log);

    // `CreateAgent` bilan bir xil tartib, faqat yozmasdan: "buzilgan" deydigan holatda false. `readOnly`: `TightenInPlace` dagidek.
    internal static bool ProfileUsable(string companion, Action<string> log, Func<RawSecurityDescriptor?, bool>? readOnly = null)
    {
        try
        {
            if (!Directory.Exists(companion)) return true;
            if (!DataDir.TightenInPlace(companion, readOnly, apply: false) && !DataDir.IsTrusted(companion))
            {
                log($"profil katalogi ishonchsiz: {companion}");
                return false;
            }
            DeviceProfile.Load(companion);
            return true;
        }
        catch (Exception e)
        {
            log($"companion profili o'qilmadi: {e.Message}");
            return false;
        }
    }

    public async Task<bool> HubReachableAsync()
    {
        using var hub = Hub();
        return await hub.ReachableAsync();
    }

    public bool InstallerBusy()
    {
        try
        {
            if (!Mutex.TryOpenExisting(@"Global\_MSIExecute", out var mutex)) return false;
            using (mutex)
            {
                try
                {
                    if (!mutex.WaitOne(0)) return true;
                }
                catch (AbandonedMutexException) { }
                mutex.ReleaseMutex();
                return false;
            }
        }
        catch (UnauthorizedAccessException) { return true; }
    }

    public bool HelperDisabled()
    {
        using var service = new ServiceController(helperService);
        return service.StartType == ServiceStartMode.Disabled;
    }

    public void DisableHelper()
    {
        using var service = Scm.OpenService(helperService, 0x0002 /* SERVICE_CHANGE_CONFIG */);
        const uint noChange = 0xffff_ffff;
        if (!ChangeServiceConfigW(service, noChange, 4 /* SERVICE_DISABLED */, noChange, null, null, 0, null, null, null, null))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{helperService} o'chirib qo'yilmadi");
    }

    public bool StopHelper()
    {
        using var service = new ServiceController(helperService);
        if (service.Status == ServiceControllerStatus.Stopped) return true;
        if (service.Status != ServiceControllerStatus.StopPending)
            try { service.Stop(); }
            catch (InvalidOperationException e) { log($"{helperService} to'xtatish so'rovi: {e.Message}"); }
        service.Refresh();
        return service.Status == ServiceControllerStatus.Stopped;
    }

    public void KillLegacyProcesses()
    {
        var prefix = legacyRoot.TrimEnd('\\') + @"\";
        foreach (var process in Process.GetProcesses())
            using (process)
            {
                if (LegacyStack.ImagePath(process.Id) is not { } image || !image.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    process.Kill();
                    process.WaitForExit(5_000);
                }
                catch (Exception e) when (e is InvalidOperationException or Win32Exception) { log($"jarayon {process.Id} tugatilmadi: {e.Message}"); }
            }
    }

    public void DeleteHelper()
    {
        using var service = Scm.OpenService(helperService, 0x0001_0000 /* DELETE */);
        if (!DeleteService(service) && Marshal.GetLastPInvokeError() is var error && error != ServiceMarkedForDelete)
            throw new Win32Exception(error, $"{helperService} qaydi olib tashlanmadi");
    }

    public IReadOnlyList<(string Name, Action Run)> Cleanup() =>
    [
        ("eski jarayonlar", KillLegacyProcesses),
        // Avval jurnal bo'yicha qaytariladi, keyin Electron qoldig'i: aks holda "oldingi qiymat" sifatida 1 qaytib yozilardi.
        ("bloklash siyosati", () => Uninstall.RestoreLock(new PolicyJournal(new RegistryPolicy(), Path.Combine(Helper, "policy-journal.json")), new UserHives())),
        ("Electron siyosati", () => LegacyLockPolicy.Clean(new RegistryPolicy(), new UserHives(), UserSids())),
        // Go exe'siga ishora qiladi; .NET veb siyosatini qo'llaganda o'zinikini yozadi.
        ("brauzer manifesti", () =>
        {
            if (Directory.Exists(Path.GetDirectoryName(NativeHost.ManifestPath))) File.Delete(NativeHost.ManifestPath);
        }),
        ("D: yozuv papkasi", () => RecordingDirs.ReownLegacy(log)),
        ("profil himoyasi", () =>
        {
            var companion = Path.Combine(dataRoot, "companion");
            if (Directory.Exists(companion) && !DataDir.TightenInPlace(companion))
                log($"{companion} Readable qoidasiga mos emas: o'zgartirilmadi, qurilma qayta ro'yxatdan o'tkazilsin");
        }),
    ];

    public void RemoveLegacy()
    {
        using (var run = Registry.LocalMachine.OpenSubKey(RunKey, writable: true))
            run?.DeleteValue(RunValue, throwOnMissingValue: false);
        KillLegacyProcesses();
        if (Directory.Exists(legacyRoot)) Directory.Delete(legacyRoot, recursive: true);
    }

    // Yuklangan va `ProfileList` dagi mahalliy/domen foydalanuvchilari.
    private static List<string> UserSids()
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var list = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList");
        return [.. Registry.Users.GetSubKeyNames().Concat(list?.GetSubKeyNames() ?? []).Where(s => s.StartsWith("S-1-5-21-", StringComparison.Ordinal))];
    }

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ChangeServiceConfigW(ServiceHandle service, uint type, uint start, uint errorControl, string? path, string? group,
        nint tag, string? dependencies, string? account, string? password, string? displayName);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DeleteService(ServiceHandle service);
}
