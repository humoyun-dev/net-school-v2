using System.Text.Json;
using System.Text.Json.Serialization;
using NetSchool.Device;

internal static partial class ProfileChecks
{
    private const string FixtureKeyPublic = "MCowBQYDK2VwAyEAB-6IXQtc1VRsO6gLGRICUpcnFXx8MtuxtI4raReXBBg";
    private const string DeviceId = "7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a";
    private const string SiteId = "0a4b9c6e-1d2f-4e3a-8b7c-5d6e7f809a1b";

    public static void Run()
    {
        var pem = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("packages/contracts/fixtures/device-signature.json")))
            .RootElement.GetProperty("vectors")[0].GetProperty("privateKeyPem").GetString()!;
        Profile(pem);
        Files();
        Clock();
    }

    // machine-store.ts `saveEnrollment` yozgan baytlar: JSON.stringify(config, null, 2) + "\n".
    private static string Config(string? extra = null, string origin = "https://hub.school.uz:8443", string publicKey = FixtureKeyPublic) =>
        $$"""
        {
          "hubOrigin": "{{origin}}",
          "deviceId": "{{DeviceId}}",
          "siteId": "{{SiteId}}",
          "publicKey": "{{publicKey}}",
          "enrolledAt": "2026-12-21T08:30:00.123Z"{{extra}}
        }

        """;

    private static string Dir(string? config, string? key, string? ca = null)
    {
        var dir = Directory.CreateTempSubdirectory("ns-profile-").FullName;
        if (config != null) File.WriteAllText(Path.Combine(dir, "device.json"), config);
        if (key != null) File.WriteAllText(Path.Combine(dir, "device.key"), key);
        if (ca != null) File.WriteAllText(Path.Combine(dir, "hub-ca.pem"), ca);
        return dir;
    }

    private static void Profile(string pem)
    {
        var dir = Dir(Config(), pem, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
        var profile = DeviceProfile.Load(dir)!;
        Check.Eq(profile.HubOrigin, new Uri("https://hub.school.uz:8443"), "Companion yozgan device.json o'qiladi: origin");
        Check.Eq(profile.DeviceId, Guid.Parse(DeviceId), "profil: deviceId");
        Check.Eq(profile.SiteId, Guid.Parse(SiteId), "profil: siteId");
        Check.Eq(profile.PublicKey, FixtureKeyPublic, "profil: publicKey");
        Check.Eq(profile.EnrolledAt, DateTimeOffset.Parse("2026-12-21T08:30:00.123Z"), "profil: enrolledAt");
        Check.Eq(profile.Key.PublicKey, FixtureKeyPublic, "profil: kalit ochiq kalitga mos");
        Check.True(profile.CaPem?.Contains("BEGIN CERTIFICATE") == true, "profil: hub-ca.pem o'qiladi");
        Check.True(DeviceProfile.Load(Dir(Config(), pem))!.CaPem is null, "hub-ca.pem bo'lmasa CaPem null");

        string[] bad =
        [
            Config(",\n  \"extra\": \"x\""),
            Config(origin: "http://hub.school.uz"),
            Config(origin: "https://hub.school.uz/api"),
            Config(origin: "https://hub.school.uz/"),
            Config(origin: "https://u@hub.school.uz"),
            Config(origin: "https://hub.school.uz:443"),
            Config().Replace("\"siteId\": \"" + SiteId + "\",", ""),
            Config().Replace(DeviceId, "not-a-uuid"),
            Config().Replace("2026-12-21T08:30:00.123Z", "2026-12-21"),
            Config().Replace("\"publicKey\"", "\"publicKey\": \"x\",\n  \"publicKey\""),
            Config(publicKey: "not+base64url"),
            Config(publicKey: "MCowBQYDK2VwAyEA" + new string('A', 43)),
            "{ bu JSON emas",
            "[]",
        ];
        for (var i = 0; i < bad.Length; i++)
            Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(bad[i], pem)), $"buzilgan device.json rad etiladi #{i}");
        Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), null)), "device.key yo'q bo'lsa ProfileException");
        Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), "garbage")), "buzilgan device.key ProfileException");
        var junk = "-----BEGIN PRIVATE KEY-----\n" + Convert.ToBase64String(new byte[64]) + "\n-----END PRIVATE KEY-----\n";
        Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), junk)), "PRIVATE KEY yorlig'i, lekin DER buzuq: ProfileException");
        using var ec = System.Security.Cryptography.ECDsa.Create();
        Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), ec.ExportPkcs8PrivateKeyPem())), "Ed25519 bo'lmagan PKCS#8 kalit: ProfileException");
        var valid = Convert.FromBase64String(string.Concat(pem.Split('\n').Where(l => !l.StartsWith("-----"))));
        foreach (var cut in new[] { 1, 10, 16, 30, valid.Length - 1 })
        {
            var truncated = "-----BEGIN PRIVATE KEY-----\n" + Convert.ToBase64String(valid[..cut]) + "\n-----END PRIVATE KEY-----\n";
            Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), truncated)), $"kesilgan PKCS#8 ({cut} bayt): ProfileException");
        }
        foreach (var blank in new[] { "", "  \n\t\n" })
            Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), pem, blank)), "bo'sh hub-ca.pem: ProfileException");
        var directory = Directory.CreateTempSubdirectory("ns-dirjson-").FullName;
        Directory.CreateDirectory(Path.Combine(directory, "device.json"));
        Check.Throws<ProfileException>(() => DeviceProfile.Load(directory), "device.json o'qib bo'lmasa (katalog) null emas, ProfileException");
        var other = DeviceKey.Generate().Key.ToPem();
        Check.Throws<ProfileException>(() => DeviceProfile.Load(Dir(Config(), other)), "kalit device.json ga mos kelmasa ProfileException");
    }

    private sealed record Saved(string Name, int Count);

    [JsonSerializable(typeof(Saved))]
    private sealed partial class StateJson : JsonSerializerContext;

    private static void Files()
    {
        var empty = Directory.CreateTempSubdirectory("ns-empty-").FullName;
        Check.True(DeviceProfile.Load(empty) is null, "bo'sh katalog null qaytaradi");
        Check.True(DeviceProfile.Load(Path.Combine(empty, "yoq")) is null, "yo'q katalog null qaytaradi");

        var file = Path.Combine(empty, "state", "s.json");
        Check.True(JsonFile.Read(file, StateJson.Default.Saved) is null, "yo'q JSON fayl null");
        JsonFile.Write(file, new Saved("a", 1), StateJson.Default.Saved);
        JsonFile.Write(file, new Saved("b", 2), StateJson.Default.Saved);
        Check.Eq(JsonFile.Read(file, StateJson.Default.Saved), new Saved("b", 2), "JSON fayl yozilgach o'qiladi");
        Check.True(Directory.GetFiles(Path.GetDirectoryName(file)!).Length == 1, "vaqtinchalik fayl qolmaydi");
        var old = file + ".1.old.tmp";
        var fresh = file + ".2.fresh.tmp";
        File.WriteAllText(old, "x");
        File.WriteAllText(fresh, "x");
        File.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddHours(-2));
        JsonFile.Write(file, new Saved("c", 3), StateJson.Default.Saved);
        Check.True(!File.Exists(old) && File.Exists(fresh), "bir soatdan eski vaqtinchalik fayl o'chiriladi, yangisi qoladi");
        File.WriteAllText(file, "{ buzuq");
        Check.True(JsonFile.Read(file, StateJson.Default.Saved) is null, "buzilgan JSON fayl null");
        File.WriteAllText(file, "null");
        Check.True(JsonFile.Read(file, StateJson.Default.Saved) is null, "null JSON fayl null");
    }

    private static void Clock()
    {
        var clock = new DeviceClock();
        var a = clock.MonotonicMs;
        Thread.Sleep(20);
        Check.True(clock.MonotonicMs - a >= 15, "MonotonicMs o'sadi");
        Check.True(Math.Abs(clock.BootWallMs - (clock.WallMs - clock.UptimeMs)) < 50, "BootWallMs = WallMs - UptimeMs");
        Check.True(Math.Abs(clock.WallMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) < 50, "WallMs UTC epoch ms");
    }
}
