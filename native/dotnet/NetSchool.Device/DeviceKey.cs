using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Pkcs;
using Org.BouncyCastle.Security;

namespace NetSchool.Device;

// Qurilma Ed25519 kaliti (ADR 0005). .NET BCL'da Ed25519 yo'q, shuning uchun BouncyCastle.
public sealed class DeviceKey
{
    // Ed25519 SPKI DER sarlavhasi (12 bayt) + 32 bayt ochiq kalit.
    private static readonly byte[] SpkiPrefix = Convert.FromHexString("302a300506032b6570032100");

    private readonly Ed25519PrivateKeyParameters _key;

    private DeviceKey(Ed25519PrivateKeyParameters key)
    {
        _key = key;
        PublicKey = Base64Url.EncodeToString([.. SpkiPrefix, .. key.GeneratePublicKey().GetEncoded()]);
    }

    // SPKI DER, paddingsiz base64url (device.json `publicKey`).
    public string PublicKey { get; }

    public static (DeviceKey Key, string PublicKey) Generate()
    {
        var key = new DeviceKey(new Ed25519PrivateKeyParameters(RandomNumberGenerator.GetBytes(32), 0));
        return (key, key.PublicKey);
    }

    // PKCS#8 "PRIVATE KEY" PEM (`generateDeviceKey` formati). Boshqasi FormatException.
    public static DeviceKey FromPem(string pem)
    {
        try
        {
            if (!PemEncoding.TryFind(pem, out var fields) || !pem.AsSpan()[fields.Label].SequenceEqual("PRIVATE KEY"))
                throw new FormatException("Kalit PKCS#8 PEM emas.");
            var der = Convert.FromBase64String(pem[fields.Base64Data].ToString());
            return PrivateKeyFactory.CreateKey(der) is Ed25519PrivateKeyParameters ed
                ? new DeviceKey(ed)
                : throw new FormatException("Kalit Ed25519 emas.");
        }
        catch (FormatException) { throw; }
        // BouncyCastle buzuq DER uchun turli istisnolar beradi (Asn1ParsingException InvalidOperationException'dan ham chiqishi mumkin):
        // hammasi FormatException bo'lsin, profil esa ProfileException beradi.
        catch (Exception e)
        {
            throw new FormatException("Kalit PKCS#8 sifatida o'qilmadi.", e);
        }
    }

    public string ToPem() =>
        PemEncoding.WriteString("PRIVATE KEY", PrivateKeyInfoFactory.CreatePrivateKeyInfo(_key).GetDerEncoded());

    public byte[] Sign(ReadOnlySpan<byte> message)
    {
        var signer = new Ed25519Signer();
        signer.Init(true, _key);
        signer.BlockUpdate(message);
        return signer.GenerateSignature();
    }

    // Kalit egaligini isbotlaydi va tokenga bog'laydi: `NSCLAIM1\n<token>\n<publicKey>`.
    public string ClaimProof(string token, string publicKey) =>
        Base64Url.EncodeToString(Sign(Encoding.UTF8.GetBytes($"NSCLAIM1\n{token}\n{publicKey}")));
}
