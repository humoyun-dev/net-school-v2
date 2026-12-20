using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace NetSchool.Setup;

internal static class Program
{
    private const string Title = "NetSchool Teacher · O‘rnatish";

    [STAThread]
    private static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        bool verifyOnly = args is ["--verify-only"];
        if (!verifyOnly && args.Length != 0)
        {
            Console.Error.WriteLine("Qo‘llash: NetSchool-Teacher-Setup.exe [--verify-only]");
            return 2;
        }
        try
        {
            var (code, message) = Execute(verifyOnly);
            if (message != null) Report(message, verifyOnly, code == 3);
            return code;
        }
        catch (Exception ex)
        {
            Report($"Amal yakunlanmadi. {ex.Message}", verifyOnly, true);
            return 1;
        }
    }

    private static (int Code, string? Message) Execute(bool verifyOnly)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763) ||
            RuntimeInformation.OSArchitecture != Architecture.X64 || RuntimeInformation.ProcessArchitecture != Architecture.X64)
            throw new PlatformNotSupportedException("Windows x64, kamida 10.0.17763 kerak.");

        var release = Release.Read();
        using var setup = File.OpenRead(Environment.ProcessPath ?? throw new IOException("Setup yo‘li aniqlanmadi."));
        using var stage = new PrivateStage();
        using var msi = release.ExtractAndLock(stage.MsiPath);
        string? ownSigner = CheckSignature("Setup", setup);
        string? msiSigner = CheckSignature("MSI", msi);
        var expected = Release.Metadata("PublisherSha256");
        if (ownSigner == null || msiSigner == null || ownSigner != msiSigner ||
            !ownSigner.Equals(expected, StringComparison.OrdinalIgnoreCase))
        {
            return (3, "Setup va MSI imzolari kutilgan noshirga tasdiqlanmadi. O‘rnatish boshlanmadi.");
        }

        TeacherMsi.CheckIdentity(stage.MsiPath, release);
        if (verifyOnly)
            return (0, $"Tasdiqlandi: NetSchool Teacher {release.Version}, {release.ProductCode}.");
        using var user = WindowsIdentity.GetCurrent();
        if (!Environment.UserInteractive || user.IsSystem || user.User == null ||
            user.User.IsWellKnown(WellKnownSidType.LocalServiceSid) || user.User.IsWellKnown(WellKnownSidType.NetworkServiceSid))
            throw new InvalidOperationException("O‘qituvchi hisobining ish stolida ishga tushiring.");
        if (MessageBoxW(0, $"NetSchool Teacher {release.Version} joriy foydalanuvchi uchun o‘rnatilsinmi?",
                Title, 0x124) != 6) return (1602, null);

        int result = TeacherMsi.Install(stage.MsiPath, release);
        return (result, $"NetSchool Teacher {release.Version} o‘rnatildi. MSI qaydi va {release.Files.Count} fayl tekshirildi." +
            (result == 3010 ? " Windows’ni qayta ishga tushirish kerak." : ""));
    }

    private static string? CheckSignature(string label, FileStream file)
    {
        try
        {
            var signer = Authenticode.VerifiedSigner(file);
            Console.WriteLine($"{label} Authenticode: {signer}");
            return signer;
        }
        catch (InvalidDataException ex)
        {
            Console.Error.WriteLine($"{label} Authenticode: {ex.Message}");
            return null;
        }
    }

    private static void Report(string message, bool verifyOnly, bool error)
    {
        (error ? Console.Error : Console.Out).WriteLine(message);
        if (!verifyOnly && OperatingSystem.IsWindows()) MessageBoxW(0, message, Title, error ? 0x10u : 0x40u);
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int MessageBoxW(nint window, string message, string title, uint flags);
}
