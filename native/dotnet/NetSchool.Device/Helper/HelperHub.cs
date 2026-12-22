using System.Text.Json;

namespace NetSchool.Device.Helper;

// Go `LoadHub` + `lazyHub`: helper katalogidan device.json (faqat hubOrigin, deviceId), ixtiyoriy hub-ca.pem va helper.key.
// Imzo `x-ns-signer: helper`. Yuklanmasa 30 s da qayta uriniladi; ishonchsiz katalogdan hech narsa o'qilmaydi.
public sealed class HelperHub(string directory, Func<bool> dirReady, IClock clock) : IHelperHub, IPolicyHub, IDisposable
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
        var body = JsonSerializer.SerializeToUtf8Bytes(status, JsonSerializerOptions.Web);
        var (code, _) = await Client().SendRawAsync(HttpMethod.Put, "/api/v1/device/helper/status", body, HubCall.Default, default);
        if (code != 204) throw new HubException(HubErrorKind.Http, code, null, null, $"status javobi {code}, 204 kutilgan");
    }

    public async Task<byte[]> PolicyAsync() =>
        (await Client().SendRawAsync(HttpMethod.Get, "/api/v1/device/helper/policy", null, HubCall.Default, default)).Body;

    public async Task ReceiptAsync(byte[] body)
    {
        var (code, _) = await Client().SendRawAsync(HttpMethod.Put, "/api/v1/device/helper/policy/receipt", body, HubCall.Default, default);
        if (code != 204) throw new HubException(HubErrorKind.Http, code, null, null, $"receipt javobi {code}, 204 kutilgan");
    }

    public void Dispose() => _client?.Dispose();

    private HubClient Client()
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

    private HubClient Load()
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
        return new HubClient(origin, ca, new RequestSigner(key, device, "helper", () => clock.WallMs));
    }
}
