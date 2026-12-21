using System.Diagnostics;
using System.Runtime.Versioning;
using Microsoft.Win32;

namespace NetSchool.Service;

// Eski stek (Go `NetSchoolHelper` + Electron Companion) shu kompyuterdami. B04 MSI `NetSchoolStudent` ni ular yonida qayd
// etadi: ikkalasi bir vaqtda imzolasa yoki bloklasa hisoblagichlar to'qnashadi. `true` paytida xizmat hech narsa qilmaydi.
internal interface ILegacyStack
{
    bool Present();
}

[SupportedOSPlatform("windows")]
internal sealed class LegacyStack : ILegacyStack
{
    private const string HelperService = "NetSchoolHelper";
    // P0c `enroll.cmd` yozgan HKLM autostart va Companion exe nomi (Go `install.RunKey`/`RunValue`, `layout.CompanionExe`).
    private const string RunKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "NetSchool Companion";
    private const string CompanionProcess = "NetSchool Companion";

    // So'rov xatosi "bor" deb hisoblanadi: noaniq holatda ikkinchi imzolovchi ishga tushmasin.
    public bool Present()
    {
        try
        {
            if (Scm.Exists(HelperService)) return true;
            using (var run = Registry.LocalMachine.OpenSubKey(RunKey))
                if (run?.GetValue(RunValue) != null) return true;
            var companions = Process.GetProcessesByName(CompanionProcess);
            foreach (var p in companions) p.Dispose();
            return companions.Length > 0;
        }
        catch (Exception)
        {
            return true;
        }
    }
}
