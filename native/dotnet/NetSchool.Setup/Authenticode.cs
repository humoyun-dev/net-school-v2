using System.Runtime.InteropServices;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace NetSchool.Setup;

internal static unsafe class Authenticode
{
    private static readonly Guid GenericVerifyV2 = new("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");

    // Sertifikat aynan WinVerifyTrust tasdiqlagan zanjirdan olinadi.
    internal static string VerifiedSigner(string verifiedPath, FileStream file)
    {
        fixed (char* path = verifiedPath)
        {
            var subject = new FileInfoNative
            {
                Size = (uint)sizeof(FileInfoNative), Path = path, Handle = file.SafeFileHandle.DangerousGetHandle()
            };
            var data = new TrustData
            {
                Size = (uint)sizeof(TrustData), UiChoice = 2, Revocation = 1, UnionChoice = 1,
                File = &subject, StateAction = 1,
                Flags = 0x1000 | 0x80 // CACHE_ONLY_URL_RETRIEVAL | REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT
            };
            try
            {
                int result = WinVerifyTrust(-1, in GenericVerifyV2, ref data);
#if LAB_SIGNATURE
                // Sinov imzosining ildizi kompyuterlarda yo'q va u yerga qo'shilmaydi ham. Fayl o'zgarmagani tekshirilgan (aks holda
                // boshqa kod chiqadi), noshir esa `PublisherSha256` bilan solishtiriladi. Relizda bu yo'l yo'q (verify --release rad etadi).
                const int untrustedRoot = unchecked((int)0x800B0109);
                if (result == untrustedRoot) result = 0;
#endif
                if (result != 0) throw new InvalidDataException($"WinVerifyTrust 0x{result:X8}");
                nint provider = WTHelperProvDataFromStateData(data.State);
                nint signer = provider == 0 ? 0 : WTHelperGetProvSignerFromChain(provider, 0, false, 0);
                var cert = signer == 0 ? null : WTHelperGetProvCertFromChain(signer, 0);
                uint size = 32;
                byte* hash = stackalloc byte[32];
                if (cert == null || cert->Size < sizeof(ProviderCertPrefix) || cert->Context == 0 ||
                    !CertGetCertificateContextProperty(cert->Context, 107, hash, ref size) || size != 32)
                    throw new InvalidDataException("Tasdiqlangan noshir sertifikati aniqlanmadi.");
                return Convert.ToHexString(new ReadOnlySpan<byte>(hash, 32));
            }
            finally
            {
                data.StateAction = 2;
                WinVerifyTrust(-1, in GenericVerifyV2, ref data);
                GC.KeepAlive(file);
            }
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfoNative { public uint Size; public char* Path; public nint Handle, KnownSubject; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProviderCertPrefix { public uint Size; public nint Context; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        public uint Size;
        public nint Policy, Sip;
        public uint UiChoice, Revocation, UnionChoice;
        public FileInfoNative* File;
        public uint StateAction;
        public nint State, Url;
        public uint Flags, UiContext;
        public nint SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern int WinVerifyTrust(nint hwnd, in Guid action, ref TrustData data);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern nint WTHelperProvDataFromStateData(nint state);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern nint WTHelperGetProvSignerFromChain(nint data, uint index, bool countersigner, uint counter);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern ProviderCertPrefix* WTHelperGetProvCertFromChain(nint signer, uint index);
    [DllImport("crypt32.dll", ExactSpelling = true)]
    private static extern bool CertGetCertificateContextProperty(nint cert, uint property, byte* value, ref uint size);
}
