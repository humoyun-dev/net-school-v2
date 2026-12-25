using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace NetSchool.Setup;

internal static class Program
{
    private const string Title = PackageRole.Product + " · O‘rnatish";
#if STUDENT_SETUP
    private const bool Student = true;
#else
    private const bool Student = false;
#endif

    [STAThread]
    private static int Main(string[] args)
    {
        // Setup oynali dastur (WinExe): cmd'dan buyruq bilan ochilganda xabarlar o'sha konsolga chiqsin (konsol bo'lmasa hech narsa).
        if (args.Length > 0 && OperatingSystem.IsWindows()) ShowOutput();
        Console.OutputEncoding = Encoding.UTF8;
        var options = SetupOptions.Parse(args, Environment.GetEnvironmentVariable("NETSCHOOL_ENROLL_TOKEN"), Student);
        // Token bola jarayonlarga muhit orqali o'tmaydi: xizmatga faqat stdin orqali beriladi.
        Environment.SetEnvironmentVariable("NETSCHOOL_ENROLL_TOKEN", null);
        if (options == null)
        {
            Console.Error.WriteLine($"{PackageRole.SetupName}: {(Student ? SetupOptions.Usage : "Qo‘llash: [--verify-only]")}");
            return 2;
        }
#if STUDENT_SETUP
        if (args.Length == 0) return SetupWindow.Run();
#endif
        // Oynasiz yo'llarda xabar oynasi ochilmaydi (GPO va masofaviy ishga tushirish osilib qolmasin).
        bool silent = options.VerifyOnly || options.Unattended;
        try
        {
            var (code, message) = Execute(options);
            if (message != null) Report(message, silent, code is not (0 or 3010));
            return code;
        }
        catch (Exception ex)
        {
            Report($"Amal yakunlanmadi. {ex.Message}", silent, true);
            return options.Unattended ? 6 : 1;
        }
    }

    internal static bool IsAdministrator()
    {
        using var caller = WindowsIdentity.GetCurrent();
        return new WindowsPrincipal(caller).IsInRole(WindowsBuiltInRole.Administrator);
    }

    internal static (int Code, string? Message) Execute(SetupOptions options)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763) ||
            RuntimeInformation.OSArchitecture != Architecture.X64 || RuntimeInformation.ProcessArchitecture != Architecture.X64)
            throw new PlatformNotSupportedException("Windows x64, kamida 10.0.17763 kerak.");

        // Bir qadamli o'rnatish: administrator va CA fayli MSI dan oldin tekshiriladi.
        string? ca = null;
        if (options.Unattended)
        {
            if (!IsAdministrator())
                return (2, "Administrator huquqi kerak (yoki GPO startup skriptida SYSTEM sifatida).");
            if (options.Ca != null && (ca = SetupOptions.ResolveCa(options.Ca, Path.GetDirectoryName(Environment.ProcessPath)!, File.Exists)) == null && Release.HubCa(options.Hub) == null)
                return (3, $"CA fayli topilmadi (Setup.exe yonidan va joriy papkadan qidirildi): {options.Ca}");
        }

        var release = Release.Read();
        using var setup = File.OpenRead(Environment.ProcessPath ?? throw new IOException("Setup yo‘li aniqlanmadi."));
        using var stage = new PrivateStage();
        using var msi = release.ExtractAndLock(stage.MsiPath);
        string? ownSigner = CheckSignature("Setup", setup.Name, setup);
        string? msiSigner = CheckSignature("MSI", stage.MsiPath, msi);
        var expected = Release.Metadata("PublisherSha256");
        if (ownSigner == null || msiSigner == null || ownSigner != msiSigner ||
            !ownSigner.Equals(expected, StringComparison.OrdinalIgnoreCase))
        {
            // Bir qadamli yo'lda 3 "hub/tarmoq" degani: o'rnatilmagan paket 6.
            return (options.Unattended ? 6 : 3, "Setup va MSI imzolari kutilgan noshirga tasdiqlanmadi. O‘rnatish boshlanmadi.");
        }

        PackageMsi.CheckIdentity(stage.MsiPath, release);
#if STUDENT_SETUP
        var machine = StudentMachine.Inspect(options.Unattended);
        string status = " " + machine.Status;
#else
        const string status = "";
#endif
        if (options.VerifyOnly)
            return (0, $"Tasdiqlandi: {PackageRole.Product} {release.Version}, {release.ProductCode}.{status}");
        if (!options.Unattended)
        {
            using var user = WindowsIdentity.GetCurrent();
            if (!Environment.UserInteractive || user.IsSystem || user.User == null ||
                user.User.IsWellKnown(WellKnownSidType.LocalServiceSid) || user.User.IsWellKnown(WellKnownSidType.NetworkServiceSid))
                throw new InvalidOperationException("Mahalliy foydalanuvchi ish stolida ishga tushiring.");
            if (MessageBoxW(0, $"{PackageRole.Product} {release.Version} {PackageRole.Scope} o‘rnatilsinmi?{status}",
                    Title, 0x124) != 6) return (1602, null);
        }

#if STUDENT_SETUP
        // Go helper turgan kompyuterga bir qadamli o'rnatish tegmaydi (o'tish alohida yo'l).
        if (options.Unattended && !options.ReplaceLegacy && machine.HelperPresent)
            return (6, "NetSchoolHelper (Go helper) o‘rnatilgan: bir qadamli o‘rnatish uni almashtirmaydi va hech narsani o‘zgartirmaydi.");
        // Tasdiqlash oynasi ochiq turganda ham profil o‘zgarishi mumkin.
        machine.RequireUnchanged();
        int result = 0;
        // Aynan shu reliz o'rnatilgan bo'lsa MSI qayta yurgizilmaydi (maintenance xizmatni to'xtatardi): ikkinchi ishga
        // tushirish va yarmida uzilgan o'rnatishni davom ettirish xavfsiz.
        if (PackageMsi.Installed(release)) release.CheckFiles();
        else
        {
            try { result = PackageMsi.Install(stage.MsiPath, release, options.Unattended); }
            finally { machine.RequireUnchanged(); }
        }
        if (result == 1602) return (options.Unattended ? 6 : result, "Windows Installer o‘rnatishni bekor qildi.");
        StudentMachine.CheckInstalledService();
        if (options.Unattended)
        {
            if (ca == null && Release.HubCa(options.Hub) is { } pem) ca = stage.WriteCa(pem);
            return (SetupOptions.ExitCode(result, SetUp(options, ca)), null);
        }
#else
        int result = PackageMsi.Install(stage.MsiPath, release, false);
#endif
        return (result, $"{PackageRole.Product} {release.Version} o‘rnatildi. MSI qaydi va {release.Files.Count} fayl tekshirildi." +
            (result == 3010 ? " Windows’ni qayta ishga tushirish kerak." : ""));
    }

#if STUDENT_SETUP
    // O'rnatilgan xizmat exe'si ro'yxatdan o'tkazadi, xizmatni sozlaydi, MeshAgent o'rnatadi va bog'laydi. Token faqat stdin'da.
    private static int SetUp(SetupOptions options, string? ca)
    {
        var (arguments, token) = options.ServiceCommand(ca);
        var start = new ProcessStartInfo(Path.Combine(PackageRole.InstallRoot, "Service", "NetSchool.Service.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var process = Process.Start(start) ?? throw new IOException("NetSchool.Service ishga tushmadi");
        process.OutputDataReceived += (_, line) => { if (line.Data != null) Console.Out.WriteLine(line.Data); };
        process.ErrorDataReceived += (_, line) => { if (line.Data != null) Console.Error.WriteLine(line.Data); };
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        if (token != null) process.StandardInput.WriteLine(token);
        process.StandardInput.Close();
        process.WaitForExit();
        return process.ExitCode;
    }
#endif

    private static string? CheckSignature(string label, string path, FileStream file)
    {
        try
        {
            var signer = Authenticode.VerifiedSigner(path, file);
            Console.WriteLine($"{label} Authenticode: {signer}");
            return signer;
        }
        catch (InvalidDataException ex)
        {
            Console.Error.WriteLine($"{label} Authenticode: {ex.Message}");
            return null;
        }
    }

    private static void Report(string message, bool silent, bool error)
    {
        (error ? Console.Error : Console.Out).WriteLine(message);
        if (!silent && OperatingSystem.IsWindows()) MessageBoxW(0, message, Title, error ? 0x10u : 0x40u);
    }

    // Ulanish chiqishni konsolga almashtiradi: faylga, quvurga yoki NUL'ga yo'naltirilgani (`> log 2>&1`) joyiga qaytariladi.
    private static void ShowOutput()
    {
        const int output = -11, error = -12;
        var before = new[] { output, error }.Select(id => (Id: id, Handle: GetStdHandle(id))).ToArray();
        AttachConsole(-1);
        foreach (var (id, handle) in before)
            if (GetFileType(handle) != 0 && !GetConsoleMode(handle, out _)) SetStdHandle(id, handle);
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AttachConsole(int processId);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern nint GetStdHandle(int id);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetStdHandle(int id, nint handle);

    // 0 — yaroqsiz tutqich. NUL ham konsol kabi 2 qaytaradi: konsol `GetConsoleMode` bilan ajratiladi.
    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern uint GetFileType(nint handle);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetConsoleMode(nint handle, out uint mode);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int MessageBoxW(nint window, string message, string title, uint flags);
}
