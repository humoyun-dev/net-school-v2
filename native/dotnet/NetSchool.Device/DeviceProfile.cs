using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Profil buzilgan: UI buni "enrollmentBroken" deb ko'rsatadi. Companion jimgina boshqa kalit bilan ishlamaydi.
public sealed class ProfileException(string message, Exception? inner = null) : Exception(message, inner);

// Mashina bo'yicha enrollment (ADR 0009): `device.json`, `device.key` (Ed25519 PKCS#8 PEM), ixtiyoriy `hub-ca.pem`.
// Format `machine-store.ts` `configSchema` bilan aynan mos (strict: ortiqcha maydon rad etiladi).
public sealed partial record DeviceProfile(
    Uri HubOrigin, Guid DeviceId, Guid SiteId, string PublicKey, DateTimeOffset EnrolledAt, DeviceKey Key, string? CaPem)
{
    private static readonly string[] Fields = ["hubOrigin", "deviceId", "siteId", "publicKey", "enrolledAt"];

    // null: qurilma ro'yxatdan o'tmagan (device.json yo'q). Buzilgan profil: ProfileException.
    public static DeviceProfile? Load(string dir)
    {
        // Faqat "fayl/katalog yo'q" ro'yxatdan o'tmaganlikni bildiradi (ENOENT); ruxsat va boshqa o'qish xatolari profilni buzilgan qiladi.
        byte[] configBytes;
        try { configBytes = File.ReadAllBytes(Path.Combine(dir, "device.json")); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw new ProfileException($"Profil o'qilmadi: {e.Message}", e); }
        try
        {
            using var json = JsonDocument.Parse(configBytes, new JsonDocumentOptions { AllowDuplicateProperties = false });
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new ProfileException("device.json obyekt emas.");
            var values = new Dictionary<string, string>();
            foreach (var property in root.EnumerateObject())
            {
                if (!Fields.Contains(property.Name)) throw new ProfileException($"device.json: ortiqcha maydon {property.Name}.");
                if (property.Value.ValueKind != JsonValueKind.String) throw new ProfileException($"device.json: {property.Name} matn emas.");
                values[property.Name] = property.Value.GetString()!;
            }
            foreach (var field in Fields)
                if (!values.ContainsKey(field)) throw new ProfileException($"device.json: {field} yo'q.");

            var origin = Origin(values["hubOrigin"]);
            if (!IsUuid(values["deviceId"]) || !IsUuid(values["siteId"])) throw new ProfileException("device.json: id UUID emas.");
            var publicKey = values["publicKey"];
            if (!PublicKeyShape().IsMatch(publicKey)) throw new ProfileException("device.json: publicKey base64url emas.");
            if (!IsIsoDateTime(values["enrolledAt"], out var enrolledAt))
                throw new ProfileException("device.json: enrolledAt ISO vaqt emas.");

            var key = DeviceKey.FromPem(File.ReadAllText(Path.Combine(dir, "device.key")));
            if (key.PublicKey != publicKey) throw new ProfileException("device.key device.json ga mos kelmaydi.");

            string? ca = null;
            try { ca = File.ReadAllText(Path.Combine(dir, "hub-ca.pem")); }
            catch (FileNotFoundException) { }
            // Bo'sh hub-ca.pem "CA yo'q" emas, buzilgan fayl: jimgina tizim ildizlariga qaytmaymiz (TLS yumshatilmaydi).
            if (ca != null && string.IsNullOrWhiteSpace(ca)) throw new ProfileException("hub-ca.pem bo'sh.");
            return new DeviceProfile(origin, Guid.Parse(values["deviceId"]), Guid.Parse(values["siteId"]), publicKey,
                enrolledAt, key, ca);
        }
        catch (Exception e) when (e is JsonException or FormatException or IOException or UnauthorizedAccessException)
        {
            throw new ProfileException($"Profil o'qilmadi: {e.Message}", e);
        }
    }

    // Faqat `https://host[:port]`: yo'l, so'rov, userinfo, standart port va katta harfli host rad etiladi (URL.origin === qiymat).
    private static Uri Origin(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != "https" || uri.UserInfo.Length != 0 ||
            !uri.Host.All(char.IsAscii) || value != "https://" + uri.Authority)
            throw new ProfileException("device.json: hubOrigin oddiy https origin emas.");
        return uri;
    }

    // z.uuid(): RFC 9562 versiya 1-8 va variant, hamda nil/max. Hub buyruqlari ham shu qoida bilan o'qiladi.
    internal static bool IsUuid(string id) =>
        id is "00000000-0000-0000-0000-000000000000" or "ffffffff-ffff-ffff-ffff-ffffffffffff" || UuidShape().IsMatch(id);

    // z.iso.datetime({ offset: true }): vaqt mintaqasi majburiy, .NET'ning bo'sh joy va mintaqasiz shakllari rad etiladi.
    internal static bool IsIsoDateTime(string text, out DateTimeOffset value)
    {
        value = default;
        return IsoShape().IsMatch(text) && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out value);
    }

    [GeneratedRegex(@"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex UuidShape();

    [GeneratedRegex(@"\A[A-Za-z0-9_-]+\z")]
    private static partial Regex PublicKeyShape();

    // z.iso.datetime({ offset: true }): vaqt mintaqasi majburiy.
    [GeneratedRegex(@"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z")]
    private static partial Regex IsoShape();
}
