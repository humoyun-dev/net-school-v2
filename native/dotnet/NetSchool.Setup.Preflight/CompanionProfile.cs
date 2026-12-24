using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Setup.Preflight;

public enum ProfileState { Blocked, Clean, Installed }
public sealed record ProfileInspection(ProfileState State, Guid? DeviceId = null)
{
    public string? Hub { get; init; }
    internal string? ConfigHash { get; init; }
    internal string? CaHash { get; init; }
    internal long KeyLength { get; init; }
    internal DateTime KeyLastWriteUtc { get; init; }
}

public static class CompanionProfile
{
    // Windows o'rnatuvchisi oddiy foydalanuvchi muhitidagi yo'lga ishonmaydi (ADR 0009).
    public static ProfileInspection InspectWindowsMachine()
    {
        if (!OperatingSystem.IsWindows()) return new(ProfileState.Blocked);
        var data = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData,
            Environment.SpecialFolderOption.DoNotVerify);
        return Inspect(Path.Combine(data, "NetSchool", "companion"));
    }

    public static ProfileInspection Inspect(string directory)
    {
        if (!Path.IsPathFullyQualified(directory)) return new(ProfileState.Blocked);
        try
        {
            var dir = new DirectoryInfo(directory);
            if (!DirectoryPresent(dir)) return new(ProfileState.Clean);

            FileInfo? config = null, key = null, ca = null;
            foreach (var entry in dir.EnumerateFileSystemInfos())
            {
                if (entry is not FileInfo file || file.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                    file.Length == 0) return new(ProfileState.Blocked);
                switch (file.Name)
                {
                    case "device.json": config = file; break;
                    case "device.key": key = file; break;
                    case "hub-ca.pem": ca = file; break;
                    default: return new(ProfileState.Blocked);
                }
            }
            if (config == null && key == null && ca == null) return new(ProfileState.Clean);
            // Kalit mazmunini faqat Companion tekshiradi. O'rnatuvchiga fayl metama'lumoti kifoya.
            if (config == null || key == null) return new(ProfileState.Blocked);
            var configBytes = ReadPublicFile(config);
            using var json = JsonDocument.Parse(configBytes, new JsonDocumentOptions { AllowDuplicateProperties = false });
            var id = ValidateConfig(json.RootElement);
            if (id == null) return new(ProfileState.Blocked);
            var caBytes = ca == null ? null : ReadPublicFile(ca);
            if (caBytes != null && !ValidCa(caBytes)) return new(ProfileState.Blocked);
            return new(ProfileState.Installed, id)
            {
                Hub = json.RootElement.GetProperty("hubOrigin").GetString(),
                ConfigHash = Convert.ToHexString(SHA256.HashData(configBytes)),
                CaHash = caBytes == null ? null : Convert.ToHexString(SHA256.HashData(caBytes)),
                KeyLength = key.Length,
                KeyLastWriteUtc = key.LastWriteTimeUtc
            };
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException or
            ArgumentException or JsonException or InvalidOperationException or CryptographicException)
        {
            return new(ProfileState.Blocked);
        }
    }

    private static bool DirectoryPresent(DirectoryInfo dir)
    {
        if (dir.Parent is { } parent && !DirectoryPresent(parent)) return false;
        FileAttributes attributes;
        try { attributes = File.GetAttributes(dir.FullName); }
        catch (FileNotFoundException) when (dir.Parent != null) { return false; }
        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != FileAttributes.Directory)
            throw new InvalidDataException("Profil yo'li oddiy katalog bo'lishi kerak.");
        return true;
    }

    private static byte[] ReadPublicFile(FileInfo file)
    {
        using var stream = file.OpenRead();
        // Enroll yozadigan JSON kichik; CA uchun helper.ts chegarasi 1 MiB.
        var length = stream.Length;
        if (length is <= 0 or > (1 << 20)) throw new InvalidDataException();
        var bytes = new byte[(int)length];
        stream.ReadExactly(bytes);
        if (stream.ReadByte() != -1) throw new InvalidDataException();
        return bytes;
    }

    private static Guid? ValidateConfig(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object || root.GetPropertyCount() != 5) return null;
        string? Field(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;

        var origin = Field("hubOrigin");
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri) || uri.Scheme != "https" ||
            uri.UserInfo.Length != 0 || !uri.Host.All(char.IsAscii) || origin != "https://" + uri.Authority)
            return null;
        var deviceId = Field("deviceId");
        if (!ValidId(deviceId) || !ValidId(Field("siteId")) || !ValidDate(Field("enrolledAt"))) return null;

        // identity.ts yozadigan Ed25519 SPKI DER sarlavhasi va 32 bayt ochiq kalit, paddingsiz base64url.
        var key = Field("publicKey");
        if (key?.Length != 59 || !key.StartsWith("MCowBQYDK2VwAyEA", StringComparison.Ordinal) ||
            !Base64Url.IsValid(key) || Base64Url.EncodeToString(Base64Url.DecodeFromChars(key)) != key) return null;
        return Guid.Parse(deviceId!);
    }

    private static bool ValidId(string? id) =>
        id is "00000000-0000-0000-0000-000000000000" or "ffffffff-ffff-ffff-ffff-ffffffffffff" ||
        (id != null && Regex.IsMatch(id, @"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));

    private static bool ValidDate(string? date)
    {
        // z.iso.datetime({ offset: true }) kasr uzunligini cheklamaydi va vaqt mintaqasini talab qiladi.
        if (date == null || !Regex.IsMatch(date,
            @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z")) return false;
        var day = date[..10];
        if (day.StartsWith("0000", StringComparison.Ordinal)) day = "2000" + day[4..];
        return DateOnly.TryParseExact(day, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
    }

    private static bool ValidCa(byte[] bytes)
    {
        // helper.ts checkCaPem kabi faqat X.509 CERTIFICATE bloklarini qabul qilamiz.
        if (bytes.Any(b => b is not (9 or 10 or 13 or >= 32 and <= 126))) return false;
        var pem = Encoding.ASCII.GetString(bytes).Trim();
        var block = Regex.Match(pem,
            @"\G[ \t\r\n]*(-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----)[ \t]*(?:\r?\n|\z)");
        while (block.Success)
        {
            using var cert = X509Certificate2.CreateFromPem(block.Groups[1].ValueSpan);
            if (block.Index + block.Length == pem.Length) return true;
            block = block.NextMatch();
        }
        return false;
    }
}
