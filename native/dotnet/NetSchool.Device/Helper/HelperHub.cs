using System.Text.Json;

namespace NetSchool.Device.Helper;

// Go `LoadHub` + `lazyHub`: helper katalogidan device.json (faqat hubOrigin, deviceId), ixtiyoriy hub-ca.pem va helper.key.
// Imzo `x-ns-signer: helper`. Yuklanmasa 30 s da qayta uriniladi; ishonchsiz katalogdan hech narsa o'qilmaydi.
public sealed class HelperHub(string directory, Func<bool> dirReady, IClock clock) : IHelperHub, IPolicyHub, ISoftwareHub, IAccountHub, IAppsHub, IDisposable
{
    private HubClient? _client;
    private long _nextLoad;
    private string _error = "";

    public async Task<HelperLockState> LockStateAsync()
    {
        var reply = await Client().SendJsonAsync(HttpMethod.Get, "/api/v1/device/helper/lock-state", null,
            DeviceJson.Default.HelperLockState, HubCall.Default, default);
        return reply is { LeaseSeconds: > 0 } ? reply : throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "lock-state javobi yaroqsiz");
    }

    public async Task ReportAsync(HelperStatus status)
    {
        var client = Client();
        var ip = client.LocalAddress;
        await SendAsync(ip);
        // Manzil faqat ulangach ma'lum bo'ladi: birinchi hisobotda yoki tarmoq almashganda darhol to'g'risi yuboriladi.
        if (client.LocalAddress != ip) await SendAsync(client.LocalAddress);

        async Task SendAsync(string? address)
        {
            var body = JsonSerializer.SerializeToUtf8Bytes(status with { Ip = address }, JsonSerializerOptions.Web);
            var (code, _) = await client.SendRawAsync(HttpMethod.Put, "/api/v1/device/helper/status", body, HubCall.Default, default);
            if (code != 204) throw new HubException(HubErrorKind.Http, code, null, null, $"status javobi {code}, 204 kutilgan");
        }
    }

    public async Task<byte[]> PolicyAsync() =>
        (await Client().SendRawAsync(HttpMethod.Get, "/api/v1/device/helper/policy", null, HubCall.Default, default)).Body;

    public async Task ReceiptAsync(byte[] body)
    {
        var (code, _) = await Client().SendRawAsync(HttpMethod.Put, "/api/v1/device/helper/policy/receipt", body, HubCall.Default, default);
        if (code != 204) throw new HubException(HubErrorKind.Http, code, null, null, $"receipt javobi {code}, 204 kutilgan");
    }

    public Task<byte[]> SoftwareActionAsync() => GetAsync("/api/v1/device/helper/software-action");

    public Task SoftwareResultAsync(string id, byte[] body) => ResultAsync("software-action", id, body);

    // Sha256 va id yo'lga qo'shiladi (hub javobi yoki diskdagi jurnaldan): faqat qat'iy ko'rinishda.
    public async Task DownloadAsync(string sha256, string file, long size, CancellationToken ct)
    {
        if (!HelperPolicy.ContentHash().IsMatch(sha256)) throw new ArgumentException("paket SHA-256'si yaroqsiz", nameof(sha256));
        await Client().DownloadAsync("/api/v1/device/helper/packages/" + sha256, file, size, ct);
    }

    public Task<byte[]> AccountActionAsync() => GetAsync("/api/v1/device/helper/account-action");

    public Task AccountResultAsync(string id, byte[] body) => ResultAsync("account-action", id, body);

    public Task AppsAsync(byte[] body) => Client().SendRawAsync(HttpMethod.Put, "/api/v1/device/helper/apps", body, HubCall.Default, default);

    private async Task<byte[]> GetAsync(string path) => (await Client().SendRawAsync(HttpMethod.Get, path, null, HubCall.Default, default)).Body;

    private async Task ResultAsync(string kind, string id, byte[] body)
    {
        if (!DeviceProfile.IsUuid(id)) throw new ArgumentException($"amal ID'si yaroqsiz: {id}", nameof(id));
        await Client().SendRawAsync(HttpMethod.Put, $"/api/v1/device/helper/{kind}/{id}/result", body, HubCall.Default, default);
    }

    public void Dispose() => _client?.Dispose();

    // Paket yuklash fondagi oqimdan ham chaqiradi.
    private HubClient Client()
    {
        lock (this) return Cached();
    }

    private HubClient Cached()
    {
        if (_client != null) return _client;
        if (clock.UptimeMs < _nextLoad) throw new InvalidOperationException(_error);
        _nextLoad = clock.UptimeMs + 30_000;
        try { return _client = Load(); }
        catch (Exception e)
        {
            _error = "hub konfiguratsiyasi yo'q: " + e.Message;
            throw new InvalidOperationException(_error, e);
        }
    }

    // Go helper'dan o'tishdan oldin: shaxs o'qiladi va sog'lom hub shu CA bilan javob beradi. So'rov IMZOSIZ (Go helper turganda
    // bu kalit bilan imzolanmaydi), shuning uchun yagona qabul qilinadigan javob hubning o'z 401 `unauthenticated` konverti.
    // Avval healthz 200: imzosiz 401 ni hub bazasiz ham qaytaradi. false: TLS/tarmoq yoki boshqa har qanday javob;
    // keyingi qadam qaytarib bo'lmaydi.
    public async Task<bool> ReachableAsync()
    {
        var (origin, ca, _) = Identity();
        using var client = new HubClient(origin, ca, null);
        Task<(int Status, byte[] Body)> Get(string path) => client.SendRawAsync(HttpMethod.Get, path, null, HubCall.Default, default);
        // Alohida try: healthz dagi 401 pastdagi "kutilgan javob"ga aylanib qolmasin.
        try { if ((await Get("/api/v1/healthz")).Status != 200) return false; }
        catch (HubException) { return false; }
        try
        {
            await Get("/api/v1/device/helper/lock-state");
            return false; // sog'lom hub imzosiz so'rovga 2xx bermaydi
        }
        catch (HubException e) { return e is { Status: 401, Code: "unauthenticated" }; }
    }

    private HubClient Load()
    {
        var (origin, ca, signer) = Identity();
        return new HubClient(origin, ca, signer);
    }

    // device.json, hub-ca.pem va helper.key: hammasi o'qilmasa istisno.
    public (Uri Origin, string? Ca, RequestSigner Signer) Identity()
    {
        if (!dirReady()) throw new InvalidOperationException("helper katalogi tekshiruvdan o'tmadi");
        using var json = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(directory, "device.json")));
        var origin = new Uri(json.RootElement.GetProperty("hubOrigin").GetString()!, UriKind.Absolute);
        if (!Guid.TryParseExact(json.RootElement.GetProperty("deviceId").GetString(), "D", out var device))
            throw new InvalidOperationException("device.json: deviceId yaroqsiz");
        string? ca = null;
        try { ca = File.ReadAllText(Path.Combine(directory, "hub-ca.pem")); }
        catch (FileNotFoundException) { }
        // Bo'sh hub-ca.pem "CA yo'q" emas, buzilgan fayl: tizim ildizlariga qaytilmaydi.
        if (ca != null && string.IsNullOrWhiteSpace(ca)) throw new InvalidOperationException("hub-ca.pem bo'sh");
        var key = DeviceKey.FromPem(File.ReadAllText(Path.Combine(directory, "helper.key")));
        return (origin, ca, new RequestSigner(key, device, "helper", () => clock.WallMs));
    }
}
