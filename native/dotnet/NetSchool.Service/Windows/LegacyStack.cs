using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32;

namespace NetSchool.Service;

// Eski stek (Go `NetSchoolHelper` + Electron Companion) shu kompyuterdami. B04 MSI `NetSchoolStudent` ni ular yonida qayd
// etadi: ikkalasi bir vaqtda imzolasa yoki bloklasa hisoblagichlar to'qnashadi. `true` paytida xizmat hech narsa qilmaydi.
internal interface ILegacyStack
{
    // null: so'rov xato berdi, javob noma'lum (chaqiruvchi oxirgi javobni saqlaydi).
    bool? Present();
    // Go `NetSchoolHelper` qaydi bor: `%ProgramData%\NetSchool\helper` holati (jurnal, lock) uniki, .NET unga tegmaydi.
    bool? HelperRegistered();
}

internal sealed partial class LegacyStack : ILegacyStack
{
    private const string HelperService = "NetSchoolHelper";
    // P0c `enroll.cmd` yozgan HKLM autostart va Companion exe (Go `install.RunKey`/`RunValue`, `layout.CompanionExe`).
    private const string RunKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "NetSchool Companion";
    private const string CompanionProcess = "NetSchool Companion";
    private const string CompanionExe = @"NetSchool\companion\NetSchool Companion.exe";

    [SupportedOSPlatform("windows")]
    public bool? HelperRegistered()
    {
        try { return Scm.Exists(HelperService); }
        catch (Exception) { return null; }
    }

    // SCM qaydi va HKLM yozuvi faqat administrator qo'li bilan paydo bo'ladi. Jarayon esa faqat `%ProgramFiles%` dagi
    // Companion exe'si bo'lsa hisoblanadi: o'quvchi Downloads'dan shu nomli exe'ni ishga tushirib, xizmatni (agent va UI ni)
    // o'chirib qo'ya olmasin. So'rov xatosi "noma'lum" (na "bor", na "yo'q"); jarayon yo'lini o'qib bo'lmasa, u Companion emas.
    [SupportedOSPlatform("windows")]
    public bool? Present()
    {
        try
        {
            if (Scm.Exists(HelperService)) return true;
            using (var run = Registry.LocalMachine.OpenSubKey(RunKey))
                if (run?.GetValue(RunValue) != null) return true;
            var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var found = false;
            foreach (var process in Process.GetProcessesByName(CompanionProcess))
                using (process)
                    found |= IsCompanionImage(ImagePath(process.Id), programFiles);
            return found;
        }
        catch (Exception)
        {
            return null;
        }
    }

    // Katta-kichik harfsiz, `\\?\` prefiksisiz to'liq yo'l bo'yicha.
    internal static bool IsCompanionImage(string? image, string programFiles)
    {
        if (string.IsNullOrEmpty(image) || programFiles.Length == 0) return false;
        if (image.StartsWith(@"\\?\", StringComparison.Ordinal)) image = image[4..];
        return string.Equals(image, programFiles.TrimEnd('\\') + @"\" + CompanionExe, StringComparison.OrdinalIgnoreCase);
    }

    [SupportedOSPlatform("windows")]
    internal static unsafe string? ImagePath(int pid)
    {
        var raw = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (raw == 0) return null;
        using var process = new KernelHandle(raw);
        var buffer = stackalloc char[1024];
        var size = 1024;
        if (!QueryFullProcessImageNameW(process, 0, buffer, ref size)) return null;
        try { return Path.GetFullPath(new string(buffer, 0, size)); }
        catch (Exception) { return null; }
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, int pid);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool QueryFullProcessImageNameW(KernelHandle process, uint flags, char* name, ref int size);
}
