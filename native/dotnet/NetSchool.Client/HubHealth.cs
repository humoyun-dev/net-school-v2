using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NetSchool.Client;

public sealed record HubHealth(string Status, string Db, string Mesh, string Central)
{
    public static async Task<HubHealth> ReadAsync(HttpClient hub, CancellationToken cancellation = default)
    {
        if (hub.BaseAddress?.Scheme != Uri.UriSchemeHttps)
            throw new ArgumentException("Hub uchun HTTPS manzili kerak.", nameof(hub));

        using var response = await hub.GetAsync("/api/v1/healthz", cancellation);
        if (response.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.ServiceUnavailable))
            throw new HttpRequestException("Hub kutilmagan HTTP holatini qaytardi.", null, response.StatusCode);

        if (!string.Equals(response.Content.Headers.ContentType?.MediaType, "application/json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Hub javobi JSON bo‘lishi kerak.");

        var health = await response.Content.ReadFromJsonAsync(HealthJson.Default.HubHealth, cancellation);
        var valid = (response.StatusCode, health) switch
        {
            (HttpStatusCode.OK, { Status: "ok", Db: "ok" }) => true,
            (HttpStatusCode.ServiceUnavailable, { Status: "degraded", Db: "down" }) => true,
            _ => false
        };
        if (!valid || health is not { Mesh: "ok" or "down" or "disabled", Central: "ok" or "stale" or "disabled" })
            throw new JsonException("Hub holati v1 formatiga mos kelmadi.");

        return health;
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(HubHealth))]
internal partial class HealthJson : JsonSerializerContext;
