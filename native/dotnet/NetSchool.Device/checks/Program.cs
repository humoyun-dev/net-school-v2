using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

// `--thumbnails`: faqat miniatura sinovlari (tez qayta yurgizish uchun).
if (args is ["--thumbnails"])
{
    await ThumbnailChecks.RunAsync();
    return 0;
}
// `--recording`: ekran yozuvi (yozuvchi, spool, yuklovchi, retention, MP4, agent).
if (args is ["--recording"])
{
    await RecordingChecks.RunAsync();
    return 0;
}
if (args is ["--mp4-sample", var samplePath])
{
    Mp4Checks.WriteSample(samplePath);
    return 0;
}
if (args is not ["--portable"])
{
    Console.Error.WriteLine("Ishlatilishi: DeviceCheck --portable | --thumbnails | --recording");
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
await RecordingChecks.RunAsync();
return 0;

[JsonSerializable(typeof(JsonNode))]
internal sealed partial class CheckJson : JsonSerializerContext;
