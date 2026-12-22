using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go `software/installer_windows.go`: WinVerifyTrust va System32 dagi msiexec. Faqat ikki shakl: `/i|/x <paket> /qn /norestart`,
// paket — yuklanmalar katalogidagi `<sha256>.msi`. Boshqa dastur, yo'l yoki argument yo'q.
internal sealed partial class MsiInstaller(string packages) : IInstaller
{
    internal static (string Program, string[] Arguments) Command(string system, string packages, bool uninstall, string package)
    {
        if (!Path.IsPathFullyQualified(package) || Path.GetFullPath(package) != package ||
            !string.Equals(Path.GetDirectoryName(package), Path.TrimEndingDirectorySeparator(packages), StringComparison.OrdinalIgnoreCase) ||
            !PackageName().IsMatch(Path.GetFileName(package)))
            throw new ArgumentException($"paket yo'li yaroqsiz: {package}", nameof(package));
        return (Path.Combine(system, "msiexec.exe"), [uninstall ? "/x" : "/i", package, "/qn", "/norestart"]);
    }

    [GeneratedRegex(@"\A[0-9a-f]{64}\.msi\z")]
    private static partial Regex PackageName();

    public Task<int> RunAsync(bool uninstall, string path, CancellationToken ct)
    {
        var (program, arguments) = Command(Environment.GetFolderPath(Environment.SpecialFolder.System), packages, uninstall, path);
        return ExitCodeAsync(program, arguments, ct);
    }

    // `ct` bekor bo'lsa jarayon o'ldiriladi va OperationCanceledException: o'ldirilgan jarayonning kodi natija emas.
    // Windows Installer o'z tranzaksiyasini (msiserver) yakunlaydi yoki qaytaradi.
    internal static async Task<int> ExitCodeAsync(string program, IReadOnlyList<string> arguments, CancellationToken ct)
    {
        var start = new ProcessStartInfo(program) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(program)! };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        ct.ThrowIfCancellationRequested();
        using var process = Process.Start(start) ?? throw new IOException($"{Path.GetFileName(program)} ishga tushmadi");
        try { await process.WaitForExitAsync(ct); }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill();
            throw;
        }
        return process.ExitCode;
    }

    // Fayldagi (embedded) imzo tizim ishonadigan nashriyotga zanjirlanadi. Bekor qilingan sertifikat tekshirilmaydi (maktab
    // tarmog'ida internet bo'lmasligi mumkin, Go bilan bir xil). Noshir aynan tekshirilgan imzodan olinadi.
    public unsafe string Signer(FileStream package, string path)
    {
        var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE"); // WINTRUST_ACTION_GENERIC_VERIFY_V2
        fixed (char* name = path)
        {
            var file = new TrustFile { Size = (uint)sizeof(TrustFile), Path = name, Handle = package.SafeFileHandle.DangerousGetHandle() };
            var data = new TrustData
            {
                Size = (uint)sizeof(TrustData), UiChoice = 2 /* WTD_UI_NONE */, UnionChoice = 1 /* WTD_CHOICE_FILE */, File = &file,
                StateAction = 1 /* VERIFY */, Flags = 0x1000 /* WTD_CACHE_ONLY_URL_RETRIEVAL */,
            };
            var result = WinVerifyTrust(-1, &action, &data);
            try
            {
                if (result != 0) throw new InvalidDataException($"imzo ishonchli emas: WinVerifyTrust 0x{result:X8}");
                var provider = WTHelperProvDataFromStateData(data.State);
                var signer = provider == 0 ? 0 : WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
                var cert = signer == 0 ? null : WTHelperGetProvCertFromChain(signer, 0);
                var hash = stackalloc byte[20];
                uint size = 20;
                if (cert == null || cert->Context == 0 || !CertGetCertificateContextProperty(cert->Context, 3 /* CERT_SHA1_HASH_PROP_ID */, hash, &size) || size != 20)
                    throw new InvalidDataException("imzolovchi sertifikati o'qilmadi");
                return Convert.ToHexStringLower(new ReadOnlySpan<byte>(hash, 20));
            }
            finally
            {
                data.StateAction = 2 /* CLOSE */;
                WinVerifyTrust(-1, &action, &data);
                GC.KeepAlive(package);
            }
        }
    }

    private unsafe struct TrustFile
    {
        public uint Size;
        public char* Path;
        public nint Handle, KnownSubject;
    }

    private unsafe struct TrustData
    {
        public uint Size;
        public nint PolicyCallback, SipClient;
        public uint UiChoice, Revocation, UnionChoice;
        public TrustFile* File;
        public uint StateAction;
        public nint State, Url;
        public uint Flags, UiContext;
        public nint SignatureSettings;
    }

    // CRYPT_PROVIDER_CERT boshlanishi (qolgan maydonlar kerak emas); tizim xotirasidan o'qiladi.
#pragma warning disable CS0649
    private struct ProviderCert
    {
        public uint Size;
        public nint Context;
    }
#pragma warning restore CS0649

    [LibraryImport("wintrust.dll")]
    private static unsafe partial int WinVerifyTrust(nint window, Guid* action, TrustData* data);

    [LibraryImport("wintrust.dll")]
    private static partial nint WTHelperProvDataFromStateData(nint state);

    [LibraryImport("wintrust.dll")]
    private static partial nint WTHelperGetProvSignerFromChain(nint data, uint signer, int counterSigner, uint index);

    [LibraryImport("wintrust.dll")]
    private static unsafe partial ProviderCert* WTHelperGetProvCertFromChain(nint signer, uint index);

    [LibraryImport("crypt32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CertGetCertificateContextProperty(nint context, uint property, byte* value, uint* size);
}
