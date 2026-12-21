using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace NetSchool.Client;

public sealed record RoomDeviceCompanion(string Presence, string? LastHeartbeatAt);

public sealed record RoomDevice(Guid Id, Guid SiteId, Guid RoomId, string Hostname, string EnrolledAt,
    RoomDeviceCompanion Companion, string Agent, JsonElement? Capabilities)
{
    // Eski hub maydonni tashlab ketishi mumkin. Undefined, null va satr qayta yozilganda ham farqlanadi.
    [JsonPropertyName("helperVersion"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public JsonElement HelperVersionField { get; init; }
    [JsonIgnore] public bool HasHelperVersion => HelperVersionField.ValueKind != JsonValueKind.Undefined;
    [JsonIgnore] public string? HelperVersion => HelperVersionField.ValueKind == JsonValueKind.String
        ? HelperVersionField.GetString() : null;
}

internal sealed record RoomDevicesResponse(RoomDevice[] Devices);

public sealed partial class ClassroomClient
{
    public async Task<RoomDevice[]> GetRoomDevicesAsync(Guid roomId, CancellationToken cancellation = default)
    {
        if (roomId == Guid.Empty) throw new ArgumentException("Xona identifikatori kerak.", nameof(roomId));
        var response = await ReadAsync($"/api/v1/rooms/{roomId:D}/devices", RosterJson.Default.RoomDevicesResponse, cancellation);
        var ids = new HashSet<Guid>();
        Guid? site = null;
        foreach (var device in response.Devices)
        {
            if (device == null || device.RoomId != roomId || device.Id == Guid.Empty || !ids.Add(device.Id) ||
                device.SiteId == Guid.Empty || (site.HasValue && device.SiteId != site))
                throw new InvalidDataException("Qurilma identifikatori yoki xona va filial doirasi mos emas.");
            site = device.SiteId;
            if (device.Agent is not ("online" or "offline" or "unknown" or "unbound") ||
                device.Companion.Presence is not ("online" or "stale" or "never"))
                throw new InvalidDataException("Qurilmaning agent yoki Companion holati yaroqsiz.");
            if (!ValidRosterTime(device.EnrolledAt) ||
                (device.Companion.LastHeartbeatAt is { } heartbeat && !ValidRosterTime(heartbeat)))
                throw new InvalidDataException("Qurilma vaqtida sana, soat va vaqt mintaqasi bo‘lishi kerak.");
            if (device.HelperVersionField.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.String) ||
                device.Capabilities is { ValueKind: not JsonValueKind.Object })
                throw new InvalidDataException("Qurilmaning helper versiyasi yoki imkoniyatlar hisoboti yaroqsiz.");
        }
        return response.Devices;
    }

    // v1 soniyaning kasr xonalarini cheklamaydi. Asl satr va UTC og‘ishi saqlanadi.
    [GeneratedRegex(@"\A[0-9]{4}-(?:0[1-9]|1[0-2])-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z")]
    private static partial Regex RosterTimestamp();

    private static bool ValidRosterTime(string text)
    {
        if (!RosterTimestamp().IsMatch(text)) return false;
        var year = int.Parse(text.AsSpan(0, 4), CultureInfo.InvariantCulture);
        var month = int.Parse(text.AsSpan(5, 2), CultureInfo.InvariantCulture);
        var day = int.Parse(text.AsSpan(8, 2), CultureInfo.InvariantCulture);
        // ISO 0000-yili kabisa, .NET taqvimi esa 0001-yildan boshlanadi.
        return day >= 1 && day <= DateTime.DaysInMonth(year == 0 ? 400 : year, month);
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false)]
[JsonSerializable(typeof(RoomDevicesResponse))]
internal partial class RosterJson : JsonSerializerContext;
