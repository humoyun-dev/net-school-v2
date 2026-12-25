using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

// `--thumbnails`: faqat miniatura sinovlari (tez qayta yurgizish uchun).
if (args is ["--thumbnails"])
{
    await ThumbnailChecks.RunAsync();
    return 0;
}
// `--reconnect`: faqat D05 (uzilishdan keyin holatni tiklash) sinovlari.
if (args is ["--reconnect"])
{
    await ReconnectChecks.RunAsync();
    return 0;
}
// `--files`: dars fayllari va topshiriqlar navbati.
if (args is ["--files"])
{
    await FileChecks.RunAsync();
    return 0;
}
// `--helper`: kuchli bloklash (lock ijarasi, tugma siyosati, reyestr jurnali, process guard, CAD, holat).
if (args is ["--helper"])
{
    ProcChecks.Run();
    await CadChecks.RunAsync();
    await HelperChecks.RunAsync();
    await OsChecks.RunAsync();
    await DutyChecks.RunAsync();
    return 0;
}
// `--duties`: dasturlar, hisoblar va MeshAgent (Task 16).
if (args is ["--duties"])
{
    await DutyChecks.RunAsync();
    return 0;
}
// `--apps`: kompyuterdagi dasturlar ro'yxati.
if (args is ["--apps"])
{
    await AppsChecks.RunAsync();
    return 0;
}
// `--setup`: ro'yxatdan o'tish, bir qadamli o'rnatish va o'chirishda qaytarish (Task 17).
if (args is ["--setup"])
{
    await EnrollChecks.RunAsync();
    await SetupChecks.RunAsync();
    await UninstallChecks.RunAsync();
    return 0;
}
// `--update`: o'zini yangilash va drayver (Task 18).
if (args is ["--update"])
{
    await UpdateChecks.RunAsync();
    return 0;
}
// `--web`: veb siyosati (PolicySync, web quvuri, HKLM brauzer siyosati).
if (args is ["--web"])
{
    await WebChecks.RunAsync();
    BrowserChecks.Run();
    return 0;
}
// `--recording`: ekran yozuvi (yozuvchi, spool, yuklovchi, retention, MP4, agent).
if (args is ["--recording"])
{
    await RecordingChecks.RunAsync();
    return 0;
}
// `--show`: o'qituvchi ekrani va o'quvchi taqdimoti (controller, quvur xabarlari, agent).
if (args is ["--show"])
{
    await ShowChecks.RunAsync();
    return 0;
}
if (args is ["--mp4-sample", var samplePath])
{
    Mp4Checks.WriteSample(samplePath);
    return 0;
}
// `--join`: papkadagi haqiqiy bo'laklarni yaxlit videoga birlashtiradi (ffmpeg bilan qo'lda solishtirish uchun).
if (args is ["--join", var joinDir]) return VideoChecks.Join(joinDir);
if (args is not ["--portable"])
{
    Console.Error.WriteLine("Ishlatilishi: DeviceCheck --portable | --thumbnails | --recording | --reconnect | --files | --helper | --duties | --web | --setup | --update | --show");
    return 64;
}
SignerChecks.Run();
ProfileChecks.Run();
await HubClientChecks.RunAsync();
BackoffChecks.Run();
VersionChecks.Run();
CapabilityChecks.Run();
I18nChecks.Run();
OverlayChecks.Run();
await CommandChecks.RunAsync();
await ShowChecks.RunAsync();
await AgentChecks.RunAsync();
await ReconnectChecks.RunAsync();
await ThumbnailChecks.RunAsync();
await RecordingChecks.RunAsync();
await FileChecks.RunAsync();
ProcChecks.Run();
await CadChecks.RunAsync();
await HelperChecks.RunAsync();
await OsChecks.RunAsync();
await DutyChecks.RunAsync();
await AppsChecks.RunAsync();
await WebChecks.RunAsync();
BrowserChecks.Run();
await EnrollChecks.RunAsync();
await SetupChecks.RunAsync();
await UninstallChecks.RunAsync();
await UpdateChecks.RunAsync();
return 0;

[JsonSerializable(typeof(JsonNode))]
internal sealed partial class CheckJson : JsonSerializerContext;
