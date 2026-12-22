using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NetSchool.Device.Helper;

namespace NetSchool.Device;

// Ro'yxatdan o'tish xatosi. ExitCode — enroll/setup chiqish kodi: 2 foydalanish yoki katalog, 3 hub/TLS/tarmoq,
// 4 rad etildi yoki allaqachon ro'yxatdan o'tgan. Xabarda token hech qachon bo'lmaydi.
public sealed class EnrollException(int exitCode, string message, Exception? inner = null) : Exception(message, inner)
{
    public int ExitCode { get; } = exitCode;
}

public sealed record EnrollRequest(string Hub, string Token, string? CaPem, string Hostname, string Arch, string? MachineId, bool Force);

// Mashina katalogidagi ikki identitet. `companion` (qurilma kaliti): `device.json` (5 maydon), `device.key`, `hub-ca.pem`;
// katalog `companion.new` dan bitta rename bilan paydo bo'ladi, shuning uchun uzilgan yozuv yarim profil qoldirmaydi
// (Setup preflight uni `Blocked` deb rad etardi). `helper` (helper kaliti): Go formati, shu jarayonda yaratiladi.
// `protect` — Windows'da katalogni SYSTEM va Administrators uchun yaratadi (`DataDir`).
public sealed class EnrollmentStore(string companion, string helper, Action<string> protect)
{
    private string Staging => companion + ".new";
    private string Previous => companion + ".old";

    public bool Exists => File.Exists(Path.Combine(companion, "device.json"));
    public DeviceProfile? Load() => DeviceProfile.Load(companion);

    // Claim'dan OLDIN: ikkala katalog yaratiladi va yozib ko'riladi (token behuda sarflanmasin).
    public void Prepare()
    {
        // Avval himoya (u ota katalogni ham tekshiradi): tekshirilmagan daraxt administrator nomidan o'chirilmaydi.
        protect(helper);
        if (Directory.Exists(Staging)) Directory.Delete(Staging, true);
        protect(Staging);
        foreach (var dir in new[] { helper, Staging })
        {
            var probe = Path.Combine(dir, ".probe");
            File.WriteAllBytes(probe, []);
            File.Delete(probe);
        }
    }

    public void Commit(Uri origin, Guid deviceId, Guid siteId, DeviceKey device, DeviceKey helperKey, string? caPem, DateTimeOffset now)
    {
        if (Directory.Exists(Previous)) Directory.Delete(Previous, true);
        // --force: eski tasdiq belgisi helper fayllari o'zgarishidan oldin olinadi. Yarmida uzilsa "ro'yxatdan o'tmagan" bo'ladi.
        if (Directory.Exists(companion)) Directory.Move(companion, Previous);
        Write(helper, "helper.key", helperKey.ToPem() + "\n");
        WriteHelperConfig(origin, deviceId, caPem);
        Write(Staging, "device.key", device.ToPem() + "\n");
        if (caPem != null) Write(Staging, "hub-ca.pem", caPem);
        Write(Staging, "device.json", Json(
            ("hubOrigin", origin.GetLeftPart(UriPartial.Authority)), ("deviceId", deviceId.ToString()), ("siteId", siteId.ToString()),
            ("publicKey", device.PublicKey), ("enrolledAt", now.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture))));
        Directory.Move(Staging, companion);
        if (Directory.Exists(Previous)) Directory.Delete(Previous, true);
    }

    // Ro'yxatdan o'tgan kompyuterda helper sozlamalari profildan qayta yoziladi (Go `set-hub`). `helper.key` faqat claim'da
    // hubga ma'lum bo'lgan: yo'q bo'lsa qayta yaratilmaydi.
    public void ConfigureHelper()
    {
        var profile = Load() ?? throw new InvalidOperationException("kompyuter ro'yxatdan o'tmagan");
        protect(helper);
        try { DeviceKey.FromPem(File.ReadAllText(Path.Combine(helper, "helper.key"))); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or FormatException)
        {
            throw new InvalidOperationException("helper.key yo'q yoki buzilgan", e);
        }
        WriteHelperConfig(profile.HubOrigin, profile.DeviceId, profile.CaPem);
    }

    private void WriteHelperConfig(Uri origin, Guid deviceId, string? caPem)
    {
        if (caPem != null) Write(helper, "hub-ca.pem", caPem);
        else File.Delete(Path.Combine(helper, "hub-ca.pem"));
        Write(helper, "device.json", Json(("hubOrigin", origin.GetLeftPart(UriPartial.Authority)), ("deviceId", deviceId.ToString())));
    }

    private static string Json(params (string Name, string Value)[] fields) =>
        new JsonObject(fields.Select(f => KeyValuePair.Create(f.Name, (JsonNode?)f.Value))).ToJsonString(
            new JsonSerializerOptions { WriteIndented = true, NewLine = "\n" }) + "\n";

    private static void Write(string directory, string name, string text) =>
        HelperFiles.Write(Path.Combine(directory, name), Encoding.UTF8.GetBytes(text));
}

// Companion `core/{enroll,helper,machine-guid}.ts`: kalitlar shu yerda yaratiladi, `NSCLAIM1` proof bilan claim qilinadi.
public static partial class Enrollment
{
    private const int MaxCaBytes = 1 << 20;

    // Hub `hostname` ni `[\x21-\x7e]{1,253}` deb talab qiladi.
    public static string SanitizeHostname(string raw)
    {
        var cleaned = NotVisible().Replace(raw, "-");
        return cleaned.Length == 0 ? "unknown" : cleaned[..Math.Min(cleaned.Length, 253)];
    }

    // Windows MachineGuid (xona tokeni uchun); yaroqsiz bo'lsa null.
    public static string? MachineId(string? value) => value != null && GuidShape().IsMatch(value) ? value : null;

    public static string Arch => RuntimeInformation.OSArchitecture == Architecture.Arm64 ? "arm64" : "x64";

    // UTF-8 BOM (Windows muharrirlari) olib tashlanadi.
    public static string ReadCaFile(string path)
    {
        if (new FileInfo(path).Length > MaxCaBytes + 3) throw new FormatException("the CA file is too large");
        return File.ReadAllText(path);
    }

    // Go helper `checkCA` qoidasi: 1 MiB gacha, faqat sarlavhasiz CERTIFICATE bloklari, har biri X.509; atrofida faqat bo'sh joy.
    public static void CheckCaPem(string pem)
    {
        if (Encoding.UTF8.GetByteCount(pem) > MaxCaBytes) throw new FormatException("the CA file is too large");
        if (pem.Any(c => c is not ('\t' or '\n' or '\r' or >= ' ' and <= '~'))) throw new FormatException("the CA file must be plain ASCII PEM");
        var rest = pem.Trim();
        if (rest.Length == 0) throw new FormatException("the CA file has no certificate");
        while (rest.Length > 0)
        {
            var block = CertificateBlock().Match(rest);
            if (!block.Success) throw new FormatException("the CA file must contain only PEM CERTIFICATE blocks");
            try { X509CertificateLoader.LoadCertificate(Convert.FromBase64String(block.Groups[1].Value)).Dispose(); }
            catch (Exception e) when (e is FormatException or CryptographicException)
            {
                throw new FormatException("the CA file contains a certificate that cannot be parsed", e);
            }
            rest = rest[block.Length..].Trim();
        }
    }

    // Qurilma va helper kalitini yaratadi, token bilan claim qiladi va ikkala katalogni yozadi. Qurilma ID sini qaytaradi.
    // Token sarflanishidan oldin tekshirib bo'ladigan hamma narsa oldin tekshiriladi; claim rad etilsa diskda hech narsa qolmaydi.
    public static async Task<Guid> EnrollAsync(EnrollRequest request, EnrollmentStore store, CancellationToken ct = default)
    {
        if (!request.Force && store.Exists)
            throw new EnrollException(4, "this computer is already enrolled; use --force to enroll it again");
        if (!Uri.TryCreate(request.Hub, UriKind.Absolute, out var origin) || origin.Scheme != Uri.UriSchemeHttps || origin.UserInfo.Length != 0 ||
            !origin.Host.All(char.IsAscii) || request.Hub != "https://" + origin.Authority)
            throw new EnrollException(2, "the hub address must be a bare https origin, e.g. https://hub.school.lan");
        if (request.CaPem != null)
        {
            try { CheckCaPem(request.CaPem); }
            catch (FormatException e) { throw new EnrollException(2, e.Message, e); }
        }
        if (!TokenShape().IsMatch(request.Token)) throw new EnrollException(2, "the enrollment token is not valid");
        var room = request.Token.StartsWith("nsk_", StringComparison.Ordinal);
        if (room && request.MachineId == null) throw new EnrollException(2, "a room token (nsk_) needs a readable Windows MachineGuid");
        try { store.Prepare(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            throw new EnrollException(2, $"cannot write the machine directory; run as an administrator: {e.Message}", e);
        }

        var (device, publicKey) = DeviceKey.Generate();
        var (helper, helperPublicKey) = DeviceKey.Generate();
        var body = new JsonObject
        {
            ["token"] = request.Token,
            ["publicKey"] = publicKey,
            ["proof"] = device.ClaimProof(request.Token, publicKey),
            ["hostname"] = SanitizeHostname(request.Hostname),
            ["capabilities"] = Capabilities.Build(new PlatformFacts(PlatformKind.Windows, request.Arch)),
            ["helperPublicKey"] = helperPublicKey,
            ["helperProof"] = helper.ClaimProof(request.Token, helperPublicKey),
        };
        if (room) (body["platform"], body["machineId"]) = ("windows", request.MachineId);

        using var hub = new HubClient(origin, request.CaPem, null);
        byte[] reply;
        try { (_, reply) = await hub.SendRawAsync(HttpMethod.Post, "/api/v1/enrollments/claim", Encoding.UTF8.GetBytes(body.ToJsonString()), HubCall.Default, ct); }
        catch (HubException e) { throw Refused(e); }
        var (deviceId, siteId) = Claimed(reply);

        try { store.Commit(origin, deviceId, siteId, device, helper, request.CaPem, DateTimeOffset.UtcNow); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            throw new EnrollException(3, $"the hub accepted device {deviceId} but the machine files were not written ({e.Message}): " +
                "retire that device in the panel and run again with a new token", e);
        }
        return deviceId;
    }

    private static (Guid Device, Guid Site) Claimed(byte[] reply)
    {
        try
        {
            using var json = JsonDocument.Parse(reply);
            string Id(string name) => json.RootElement.GetProperty(name).GetString() is { } id && DeviceProfile.IsUuid(id) ? id : throw new FormatException(name);
            return (Guid.Parse(Id("deviceId")), Guid.Parse(Id("siteId")));
        }
        catch (Exception e) when (e is JsonException or FormatException or KeyNotFoundException or InvalidOperationException)
        {
            throw new EnrollException(3, "the hub answered with an unexpected body", e);
        }
    }

    private static EnrollException Refused(HubException e) => e switch
    {
        { Kind: HubErrorKind.Tls } => new(3, "the hub certificate is not trusted; check --hub and --ca", e),
        { Status: (int)HttpStatusCode.TooManyRequests } => new(3, "the hub is busy (429, too many enrollment attempts); try again later", e),
        // reason: `conflict` ichidagi aniq sabab (already_enrolled, token_device_limit, ...).
        { Kind: HubErrorKind.Http, Status: >= 400 and < 500 } => new(4,
            $"the hub rejected the enrollment ({string.Join(' ', new[] { e.Status.ToString(), e.Code, e.Reason }.Where(s => !string.IsNullOrEmpty(s)))})", e),
        _ => new(3, $"cannot reach the hub ({e.Kind.ToString().ToLowerInvariant()})", e),
    };

    [GeneratedRegex(@"[^\x21-\x7e]")]
    private static partial Regex NotVisible();

    // Go `ValidateToken`: ko'rinadigan ASCII, 512 belgigacha (proof satri yangi qator bilan buzilmasin).
    [GeneratedRegex(@"\A[\x21-\x7e]{1,512}\z")]
    private static partial Regex TokenShape();

    [GeneratedRegex(@"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z")]
    private static partial Regex GuidShape();

    [GeneratedRegex(@"\A-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END CERTIFICATE-----[ \t]*(?:\r?\n|\z)")]
    private static partial Regex CertificateBlock();
}

// `enroll` buyrug'i (xizmat exe'si va sinov xosti). Token argv'da emas: muhit o'zgaruvchisi yoki stdin.
public static class EnrollCli
{
    private const string Usage = "usage: enroll --hub <https-origin> [--ca <pem-file>] [--force] [--token-stdin]\n" +
        "  token: NETSCHOOL_ENROLL_TOKEN muhit o'zgaruvchisi yoki stdin (--token-stdin)";

    public static async Task<int> RunAsync(string[] args, string? environmentToken, Func<string?> readLine, Func<string?> machineGuid,
        EnrollmentStore store, Action<string> output, Action<string> error)
    {
        string? hub = null, caFile = null;
        bool force = false, stdin = false;
        for (var i = 0; i < args.Length; i++)
        {
            var value = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal) ? args[i + 1] : null;
            if (args[i] == "--force") force = true;
            else if (args[i] == "--token-stdin") stdin = true;
            else if (args[i] == "--hub" && value != null) (hub, i) = (value, i + 1);
            else if (args[i] == "--ca" && value != null) (caFile, i) = (value, i + 1);
            else
            {
                // Argument qiymati chiqarilmaydi: u token bo'lishi mumkin.
                error(Usage);
                return 2;
            }
        }
        // Trim: cmd.exe `set X=... &&` qiymat oxiriga bo'sh joy qo'shadi.
        var token = (stdin ? readLine() : environmentToken)?.Trim();
        if (hub == null || string.IsNullOrEmpty(token))
        {
            error($"--hub and an enrollment token are required\n{Usage}");
            return 2;
        }
        string? ca = null;
        if (caFile != null)
        {
            try { ca = Enrollment.ReadCaFile(caFile); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or FormatException or ArgumentException)
            {
                error($"cannot read the CA file: {caFile}");
                return 2;
            }
        }
        try
        {
            var id = await Enrollment.EnrollAsync(new EnrollRequest(hub, token, ca, Dns.GetHostName(), Enrollment.Arch,
                Enrollment.MachineId(machineGuid()), force), store);
            output($"enrolled: device {id}");
            return 0;
        }
        catch (EnrollException e)
        {
            error(e.Message);
            return e.ExitCode;
        }
    }
}
