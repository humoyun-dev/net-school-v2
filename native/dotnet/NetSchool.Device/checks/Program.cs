using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

if (args is not ["--portable"])
{
    Console.Error.WriteLine("Ishlatilishi: DeviceCheck --portable");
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
return 0;

[JsonSerializable(typeof(JsonNode))]
internal sealed partial class CheckJson : JsonSerializerContext;
