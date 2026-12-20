#:property PublishAot=false
#:project ../../native/dotnet/NetSchool.Setup.Preflight/NetSchool.Setup.Preflight.csproj

using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json.Nodes;
using NetSchool.Setup.Preflight;

const string id = "7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a";
const string metadata = """
    {"deviceId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","hubOrigin":"https://hub.school.lan:8443",
     "siteId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","enrolledAt":"2026-11-02T08:00:00.000Z",
     "publicKey":"MCowBQYDK2VwAyEAB-6IXQtc1VRsO6gLGRICUpcnFXx8MtuxtI4raReXBBg"}
    """;

var root = Directory.CreateTempSubdirectory();
var dir = Path.Combine(root.FullName, "companion");
var config = Path.Combine(dir, "device.json");
var key = Path.Combine(dir, "device.key");
var ca = Path.Combine(dir, "hub-ca.pem");
int passed = 0;

void Check(string name, ProfileState state)
{
    var before = Directory.Exists(dir) ? Directory.GetFileSystemEntries(dir).Order().ToArray() : null;
    var result = CompanionProfile.Inspect(dir);
    if (result.State != state || result.DeviceId != (state == ProfileState.Installed ? Guid.Parse(id) : (Guid?)null))
        throw new Exception($"{name}: {result.State}");
    if (before == null ? Directory.Exists(dir) : !before.SequenceEqual(Directory.GetFileSystemEntries(dir).Order()))
        throw new Exception($"{name}: katalog o'zgardi");
    passed++;
}

void Field(string name, string value, ProfileState expected)
{
    var fields = JsonNode.Parse(metadata)!.AsObject();
    fields[name] = value;
    File.WriteAllText(config, fields.ToJsonString());
    Check(name, expected);
}

try
{
    Check("Yo'q katalog", ProfileState.Clean);
    Directory.CreateDirectory(dir);
    Check("Bo'sh katalog", ProfileState.Clean);
    var tmp = Path.Combine(dir, "device.key.123.tmp");
    File.WriteAllText(tmp, "x");
    Check("Uzilgan atomik yozuv", ProfileState.Blocked);
    File.Delete(tmp);
    File.WriteAllText(ca, "x");
    Check("Faqat CA", ProfileState.Blocked);
    File.Delete(ca);
    File.WriteAllText(config, metadata);
    Check("Faqat JSON", ProfileState.Blocked);
    File.WriteAllText(key, "");
    Check("Bo'sh kalit", ProfileState.Blocked);
    File.Delete(config);
    File.WriteAllText(key, "opaque fixture");
    if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(key, UnixFileMode.None);
    Check("Faqat kalit", ProfileState.Blocked);
    File.WriteAllText(config, metadata);
    var keyTime = File.GetLastWriteTimeUtc(key);
    Check("Saqlangan qurilma", ProfileState.Installed);
    Check("Takroriy tekshiruv", ProfileState.Installed);
    if (File.ReadAllText(config) != metadata || File.GetLastWriteTimeUtc(key) != keyTime)
        throw new Exception("Mavjud profil o'zgardi");

    var original = CompanionProfile.Inspect(dir);
    void CompareSnapshot(bool same)
    {
        var current = CompanionProfile.Inspect(dir);
        if (current.State != ProfileState.Installed || current.DeviceId != original.DeviceId || (current == original) != same)
            throw new Exception("O‘rnatish oldi va keyingi profil taqqoslanmadi.");
        passed++;
    }
    CompareSnapshot(true);
    File.SetLastWriteTimeUtc(key, keyTime.AddMinutes(-1));
    CompareSnapshot(false);
    File.SetLastWriteTimeUtc(key, keyTime);
    File.WriteAllText(config, metadata.Replace("hub.school.lan", "newhub.school.lan"));
    CompareSnapshot(false);
    File.WriteAllText(config, metadata);
    CompareSnapshot(true);

    Field("hubOrigin", "https://[::1]:8443", ProfileState.Installed);
    Field("enrolledAt", "2028-02-29T23:59:58.123456789+05:00", ProfileState.Installed);
    Field("siteId", "00000000-0000-0000-0000-000000000000", ProfileState.Installed);
    foreach (var origin in new[] { "http://hub", "https://hub/", "https://hub/p", "https://hub?q", "https://hub#x",
                                   "https://user@hub", "https://@hub", "https://HUB", "https://hub:443" })
        Field("hubOrigin", origin, ProfileState.Blocked);
    Field("deviceId", "not-a-uuid", ProfileState.Blocked);
    Field("siteId", "1c2d3e4f-5a6b-0c7d-8e9f-a0b1c2d3e4f5", ProfileState.Blocked);
    Field("siteId", "1c2d3e4f-5a6b-4c7d-1e9f-a0b1c2d3e4f5", ProfileState.Blocked);
    Field("publicKey", "badSPKI", ProfileState.Blocked);
    Field("publicKey", new string('A', 59), ProfileState.Blocked);
    Field("enrolledAt", "2026-02-29T12:34:56Z", ProfileState.Blocked);
    Field("enrolledAt", "2026-02-28T12:34:56", ProfileState.Blocked);
    Field("schemaVersion", "2", ProfileState.Blocked);
    foreach (var invalid in new[] { "", "{", "[]", "{}", metadata.Replace("\"siteId\"", "\"roomId\""),
                                    metadata.Replace("\"siteId\"", "\"deviceId\""), metadata.Replace($"\"{id}\"", "null") })
    {
        File.WriteAllText(config, invalid);
        Check("Buzilgan JSON", ProfileState.Blocked);
    }

    File.WriteAllText(config, metadata);
    using var signer = ECDsa.Create();
    var request = new CertificateRequest("CN=preflight.test", signer, HashAlgorithmName.SHA256);
    using var cert = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
    var pem = cert.ExportCertificatePem();
    File.WriteAllText(ca, pem + "\r\n" + pem);
    Check("Ikkita sertifikat", ProfileState.Installed);
    CompareSnapshot(false);
    foreach (var invalid in new[] { "", "no certificate", pem + "\njunk", pem.Replace("-----\n", "----- "),
                                   pem.Replace("BEGIN CERTIFICATE", "BEGIN PUBLIC KEY"), "-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----" })
    {
        File.WriteAllText(ca, invalid);
        Check("Buzilgan CA", ProfileState.Blocked);
    }
    File.WriteAllBytes(ca, new byte[(1 << 20) + 1]);
    Check("Haddan tashqari katta CA", ProfileState.Blocked);
    File.Delete(ca);
    Directory.CreateDirectory(ca);
    Check("CA o'rnidagi katalog", ProfileState.Blocked);
    Directory.Delete(ca);

    if (!OperatingSystem.IsWindows())
    {
        File.SetUnixFileMode(config, UnixFileMode.None);
        Check("JSON uchun ruxsat yo'q", ProfileState.Blocked);
        File.SetUnixFileMode(config, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        File.CreateSymbolicLink(ca, key);
        Check("Kalitga ishora qilgan CA", ProfileState.Blocked);
        File.Delete(ca);
        File.Delete(config);
        File.CreateSymbolicLink(config, "/absent-preflight-fixture");
        Check("Uzilgan JSON havolasi", ProfileState.Blocked);
        File.Delete(config);
        Directory.Move(dir, dir + "-saqlangan");
        Directory.CreateSymbolicLink(dir, dir + "-saqlangan");
        Check("Profil katalogiga havola", ProfileState.Blocked);
        if (CompanionProfile.Inspect(Path.Combine(dir, "missing")).State != ProfileState.Blocked)
            throw new Exception("Ota katalogdagi havola qabul qilindi");
        passed++;
        Directory.Delete(dir);
        Directory.CreateDirectory(dir);
        File.SetUnixFileMode(dir, UnixFileMode.None);
        try
        {
            // Docker sinovi imtiyozsiz foydalanuvchida ishlaydi.
            if (CompanionProfile.Inspect(dir).State != ProfileState.Blocked)
                throw new Exception("O'qish ruxsatisiz katalog bo'sh deb topildi");
            passed++;
        }
        finally { File.SetUnixFileMode(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute); }
    }
    Console.WriteLine($"{passed} ta profil tekshiruvi o'tdi.");
}
finally { root.Delete(recursive: true); }
