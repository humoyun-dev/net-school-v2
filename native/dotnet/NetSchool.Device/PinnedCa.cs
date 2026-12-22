using System.Net.Security;
using System.Security.Cryptography.X509Certificates;

namespace NetSchool.Device;

// Hub sertifikatini tekshirish. TLS tekshiruvi hech qachon o'chirilmaydi: CA berilsa faqat unga ishoniladi
// (tizim ildizlariga emas), aks holda tizim natijasi aynan `None` bo'lishi shart.
public static class PinnedCa
{
    public static bool Validate(X509Certificate2? leaf, X509Chain? chain, SslPolicyErrors errors, string? caPem)
    {
        // Nom mos kelmasa yoki sertifikat kelmasa, CA nima bo'lishidan qat'i nazar rad.
        if ((errors & (SslPolicyErrors.RemoteCertificateNameMismatch | SslPolicyErrors.RemoteCertificateNotAvailable)) != 0)
            return false;
        if (caPem == null) return errors == SslPolicyErrors.None;
        if (leaf == null) return false;
        var roots = new X509Certificate2Collection();
        try
        {
            roots.ImportFromPem(caPem);
            if (roots.Count == 0) return false;
            using var own = new X509Chain();
            own.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
            own.ChainPolicy.CustomTrustStore.AddRange(roots);
            own.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
            own.ChainPolicy.ApplicationPolicy.Add(new System.Security.Cryptography.Oid("1.3.6.1.5.5.7.3.1")); // serverAuth
            // Hub yuborgan oraliq sertifikatlar zanjirni to'ldirishi mumkin, lekin ishonch faqat `roots`dan.
            if (chain != null)
                foreach (var element in chain.ChainElements) own.ChainPolicy.ExtraStore.Add(element.Certificate);
            return own.Build(leaf);
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            return false;
        }
        finally
        {
            foreach (var root in roots) root.Dispose();
        }
    }
}
