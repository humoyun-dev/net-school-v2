using System.Text.Json.Serialization;

namespace NetSchool.Device.Helper;

// PUT /device/helper/status tanasi (`helperStatusSchema`).
public sealed record HelperStatus
{
    public required string Version { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string[]? Features { get; init; }
    public required string Hook { get; init; }
    public required string Policy { get; init; }
    public required string ProcessGuard { get; init; }
    public required string Cad { get; init; }
    public required string Companion { get; init; }
    public required string MeshAgent { get; init; }
    // Hisoblar inventari; hali yig'ilmagan yoki o'qilmagan bo'lsa yuborilmaydi.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public AccountInventory? Inventory { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Ip { get; init; }
}

public static class HelperComponent
{
    public const string Active = "active", Off = "off", Failed = "failed";
}
