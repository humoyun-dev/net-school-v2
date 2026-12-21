using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device;

// stdout'da bitta JSON qator. Bu vazifada faqat `request` buyrug'i bor; keyingi vazifalar agentni qo'shadi.
// Ishlatilishi: request --profile <dir> --method <M> --path <p> [--body <json>]
if (args is not ["request", .. var rest] || rest.Length % 2 != 0)
{
    Console.Error.WriteLine("Ishlatilishi: request --profile <dir> --method <M> --path <p> [--body <json>]");
    return 64;
}
var options = new Dictionary<string, string>();
for (var i = 0; i < rest.Length; i += 2) options[rest[i]] = rest[i + 1];
if (!options.TryGetValue("--profile", out var dir) || !options.TryGetValue("--method", out var method) ||
    !options.TryGetValue("--path", out var path))
{
    Console.Error.WriteLine("--profile, --method va --path kerak.");
    return 64;
}

var profile = DeviceProfile.Load(dir) ?? throw new InvalidOperationException("Profil yo'q.");
var clock = new DeviceClock();
using var hub = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs));
var body = options.TryGetValue("--body", out var text) ? Encoding.UTF8.GetBytes(text) : null;
try
{
    var (status, bytes) = await hub.SendRawAsync(new HttpMethod(method), path, body, HubCall.Default, CancellationToken.None);
    Console.WriteLine(new JsonObject { ["http"] = status, ["body"] = Parse(bytes) }.ToJsonString());
    return 0;
}
catch (HubException e) when (e.Kind == HubErrorKind.Http)
{
    var error = new JsonObject { ["code"] = e.Code, ["reason"] = e.Reason };
    Console.WriteLine(new JsonObject { ["http"] = e.Status, ["body"] = new JsonObject { ["error"] = error } }.ToJsonString());
    return 0;
}
catch (HubException e)
{
    Console.WriteLine(new JsonObject { ["http"] = 0, ["error"] = e.Kind.ToString().ToLowerInvariant() }.ToJsonString());
    return 2;
}

static JsonNode? Parse(byte[] bytes)
{
    if (bytes.Length == 0) return null;
    try { return JsonNode.Parse(bytes); }
    catch (JsonException) { return JsonValue.Create(Encoding.UTF8.GetString(bytes)); }
}
