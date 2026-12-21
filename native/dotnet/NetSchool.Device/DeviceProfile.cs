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
        var configPath = Path.Combine(dir, "device.json");
        if (!File.Exists(configPath)) return null;
        try
        {
            using var json = JsonDocument.Parse(File.ReadAllBytes(configPath),
                new JsonDocumentOptions { AllowDuplicateProperties = false });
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
            if (!Id(values["deviceId"]) || !Id(values["siteId"])) throw new ProfileException("device.json: id UUID emas.");
            var publicKey = values["publicKey"];
            if (!PublicKeyShape().IsMatch(publicKey)) throw new ProfileException("device.json: publicKey base64url emas.");
            if (!EnrolledShape().IsMatch(values["enrolledAt"]) ||
                !DateTimeOffset.TryParse(values["enrolledAt"], CultureInfo.InvariantCulture, DateTimeStyles.None, out var enrolledAt))
                throw new ProfileException("device.json: enrolledAt ISO vaqt emas.");

            var keyPath = Path.Combine(dir, "device.key");
            if (!File.Exists(keyPath)) throw new ProfileException("device.key yo'q.");
            var key = DeviceKey.FromPem(File.ReadAllText(keyPath));
            if (key.PublicKey != publicKey) throw new ProfileException("device.key device.json ga mos kelmaydi.");

            var caPath = Path.Combine(dir, "hub-ca.pem");
            return new DeviceProfile(origin, Guid.Parse(values["deviceId"]), Guid.Parse(values["siteId"]), publicKey,
                enrolledAt, key, File.Exists(caPath) ? File.ReadAllText(caPath) : null);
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

    // z.uuid(): RFC 9562 versiya 1-8 va variant, hamda nil/max.
    private static bool Id(string id) =>
        id is "00000000-0000-0000-0000-000000000000" or "ffffffff-ffff-ffff-ffff-ffffffffffff" || UuidShape().IsMatch(id);

    [GeneratedRegex(@"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex UuidShape();

    [GeneratedRegex(@"\A[A-Za-z0-9_-]+\z")]
    private static partial Regex PublicKeyShape();

    // z.iso.datetime({ offset: true }): vaqt mintaqasi majburiy.
    [GeneratedRegex(@"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z")]
    private static partial Regex EnrolledShape();
}
