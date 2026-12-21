using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

// `--thumbnails`: faqat miniatura sinovlari (tez qayta yurgizish uchun).
if (args is ["--thumbnails"])
{
    await ThumbnailChecks.RunAsync();
    return 0;
}
if (args is not ["--portable"])
{
    Console.Error.WriteLine("Ishlatilishi: DeviceCheck --portable | --thumbnails");
    return 64;
}
SignerChecks.Run();
ProfileChecks.Run();
await HubClientChecks.RunAsync();
BackoffChecks.Run();
CapabilityChecks.Run();
I18nChecks.Run();
OverlayChecks.Run();
await CommandChecks.RunAsync();
await AgentChecks.RunAsync();
await ThumbnailChecks.RunAsync();
return 0;

[JsonSerializable(typeof(JsonNode))]
internal sealed partial class CheckJson : JsonSerializerContext;
