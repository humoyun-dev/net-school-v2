#:project ../../native/dotnet/NetSchool.Client/NetSchool.Client.csproj

using System.Net;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using NetSchool.Client;

using var input = JsonDocument.Parse(await Console.In.ReadToEndAsync());
var root = input.RootElement;
var origin = new Uri(root.GetProperty("origin").GetString()!);
using var ca = X509Certificate2.CreateFromPem(root.GetProperty("ca").GetString()!);
using var transport = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false };
transport.SslOptions.CertificateChainPolicy = new X509ChainPolicy {
    TrustMode = X509ChainTrustMode.CustomRootTrust, CustomTrustStore = { ca }
};
var results = new JsonArray();
foreach (var item in root.GetProperty("requests").EnumerateArray())
{
    using var hub = new HttpClient(transport, disposeHandler: false) { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(10) };
    if (item.TryGetProperty("cookie", out var cookie))
        hub.DefaultRequestHeaders.Add("Cookie", cookie.GetString());
    hub.DefaultRequestHeaders.Add("x-correlation-id", root.GetProperty("correlationId").GetString());
    var client = new ClassroomClient(hub);
    var path = item.GetProperty("path").GetString()!;
    try
    {
        JsonNode? body;
        var http = 200;
        if (path == "/api/v1/me")
            body = JsonSerializer.SerializeToNode(await client.GetSessionAsync(), ProbeJson.Default.SessionProfile);
        else if (path == "/api/v1/sites")
            body = SitesBody(await client.GetSitesAsync());
        else if (path.Split('/') is ["", "api", "v1", "sites", var site, "rooms"])
            body = RoomsBody(await client.GetRoomsAsync(Guid.Parse(site)));
        else if (path.Split('/') is ["", "api", "v1", "rooms", var room, "lessons", "active"])
        {
            var roomId = Guid.Parse(room);
            var lesson = await client.GetActiveLessonAsync(roomId);
            body = new JsonObject { ["lesson"] = JsonSerializer.SerializeToNode(lesson, ProbeJson.Default.Lesson) };
        }
        else if (path.Split('/') is ["", "api", "v1", "lessons", var lessonId, "commands"] && item.TryGetProperty("message", out var message))
        {
            var result = await client.SendMessageAsync(Guid.Parse(lessonId), message.GetProperty("text").GetString()!,
                message.GetProperty("requestId").GetGuid());
            body = JsonSerializer.SerializeToNode(result, ProbeJson.Default.ClassroomCommand);
            http = 202;
        }
        else if (path == "/api/v1/media")
            body = new JsonObject { ["enabled"] = await client.IsMediaEnabledAsync() };
        else if (item.TryGetProperty("show", out var action))
        {
            var uri = new Uri(origin, path);
            if (uri.Segments.Length < 6) throw new InvalidDataException("Namoyish manzili xato.");
            var lesson = Guid.Parse(uri.Segments[4].TrimEnd('/'));
            if (action.GetString() == "start")
            {
                var access = await client.StartTeacherShowAsync(lesson);
                body = new JsonObject { ["showId"] = access.ShowId, ["role"] = access.Role };
                if (access.ToString().Contains(access.Token, StringComparison.Ordinal))
                    throw new InvalidOperationException("Token jurnalga chiqdi.");
            }
            else
            {
                var showId = Guid.Parse(System.Web.HttpUtility.ParseQueryString(uri.Query)["showId"]!);
                if (action.GetString() == "renew") await client.RenewTeacherShowAsync(lesson, showId);
                else if (action.GetString() == "stop") await client.StopTeacherShowAsync(lesson, showId);
                else throw new InvalidDataException("Namoyish amali noma’lum.");
                http = 204;
                body = null;
            }
        }
        else if (path.Split('/') is ["", "api", "v1", "commands", var commandId])
            body = JsonSerializer.SerializeToNode(await client.GetCommandAsync(Guid.Parse(commandId)), ProbeJson.Default.ClassroomCommand);
        else if (new Uri(origin, path) is { AbsolutePath: "/api/v1/events" } eventsUri)
        {
            var query = System.Web.HttpUtility.ParseQueryString(eventsUri.Query);
            var page = await client.GetRoomEventsAsync(Guid.Parse(query["roomId"]!), query["after"]);
            body = JsonSerializer.SerializeToNode(page, ProbeJson.Default.RoomEventsPage);
        }
        else throw new InvalidDataException("Sinov marshruti noma’lum.");
        results.Add(new JsonObject { ["http"] = http, ["body"] = body });
    }
    catch (HubRequestException ex)
    {
        var error = new JsonObject { ["code"] = ex.Code, ["message"] = ex.Message, ["correlationId"] = ex.CorrelationId };
        if (ex.Reason != null) error["reason"] = ex.Reason;
        results.Add(new JsonObject { ["http"] = (int)ex.StatusCode!, ["body"] = new JsonObject { ["error"] = error } });
    }
}
// Saqlangan javob boshqa xonaga tegishli, eskirgan yoki to‘liqsiz bo‘lsa, mijoz uni dars sifatida ko‘rsatmasin.
if (results.Select(row => row?["body"]).FirstOrDefault(body => body?["lesson"] != null) is { } source)
{
    var active = source.DeepClone();
    var activeRoom = Guid.Parse(active["lesson"]!["roomId"]!.GetValue<string>());
    await RejectSaved<JsonException>("{}", client => client.GetActiveLessonAsync(activeRoom));
    await RejectSaved<InvalidDataException>(active.ToJsonString(), client => client.GetActiveLessonAsync(Guid.NewGuid()));
    active["lesson"]!["status"] = "ended";
    await RejectSaved<InvalidDataException>(active.ToJsonString(), client => client.GetActiveLessonAsync(activeRoom));
}
await CheckDirectoryAsync();
if (root.GetProperty("requests").EnumerateArray().Any(r => r.TryGetProperty("show", out _)))
{
    foreach (var (url, role) in new[] {
        ("ws://hub.test", "publish"), ("wss://other.test", "publish"), ("wss://hub.test:444", "publish"),
        ("wss://hub.test/other", "publish"), ("wss://user@hub.test", "publish"), ("wss://hub.test/#fragment", "publish"),
        ("wss://hub.test", "watch") })
    {
        var response = new JsonObject { ["url"] = url, ["token"] = "fixture", ["role"] = role, ["showId"] = Guid.NewGuid() };
        using var fake = new HttpClient(new SavedResponse(response.ToJsonString())) { BaseAddress = new Uri("https://hub.test") };
        try { await new ClassroomClient(fake).StartTeacherShowAsync(Guid.NewGuid()); }
        catch (InvalidDataException) { continue; }
        throw new InvalidOperationException("Mijoz yaroqsiz namoyish ruxsatini qabul qildi.");
    }
}
Console.WriteLine(results.ToJsonString());

static JsonObject SitesBody(Site[] sites) => new() { ["sites"] = JsonSerializer.SerializeToNode(sites, ProbeJson.Default.SiteArray) };
static JsonObject RoomsBody(Room[] rooms) => new() { ["rooms"] = JsonSerializer.SerializeToNode(rooms, ProbeJson.Default.RoomArray) };

static async Task CheckDirectoryAsync()
{
    // O‘qish shartnomasida nom satrdir. Yozishdagi trim va 100 belgilik chegara eski nomni o‘zgartirmasin.
    var name = "  A\nB\t— «101»! " + new string('x', 101);
    var site = new Site(Guid.NewGuid(), name, null);
    var room = new Room(Guid.NewGuid(), site.Id, name);
    Site[] sites = [site, new(Guid.NewGuid(), "", ""), new(Guid.NewGuid(), "Toshkent", "toshkent")];
    using (var hub = FixtureHub(SitesBody(sites).ToJsonString()))
        if (!(await new ClassroomClient(hub).GetSitesAsync()).SequenceEqual(sites))
            throw new InvalidOperationException("Filial nomi, tartibi yoki Mesh domeni o‘zgardi.");
    using (var hub = FixtureHub(RoomsBody([room]).ToJsonString()))
        if (!(await new ClassroomClient(hub).GetRoomsAsync(site.Id)).SequenceEqual([room]))
            throw new InvalidOperationException("Xona nomi yoki filial identifikatori o‘zgardi.");

    static Task ReadSites(ClassroomClient client) => client.GetSitesAsync();
    Task ReadRooms(ClassroomClient client) => client.GetRoomsAsync(site.Id);
    await RejectSaved<InvalidDataException>(SitesBody([site, site]).ToJsonString(), ReadSites);
    await RejectSaved<InvalidDataException>(SitesBody([site with { Id = Guid.Empty }]).ToJsonString(), ReadSites);
    await RejectSaved<InvalidDataException>(RoomsBody([room, room]).ToJsonString(), ReadRooms);
    await RejectSaved<InvalidDataException>(RoomsBody([room with { Id = Guid.Empty }]).ToJsonString(), ReadRooms);
    await RejectSaved<InvalidDataException>(RoomsBody([room with { SiteId = Guid.NewGuid() }]).ToJsonString(), ReadRooms);
    await RejectSaved<InvalidDataException>("""{"rooms":[null]}""", ReadRooms);
    await RejectSaved<JsonException>($$"""{"sites":[{"id":"{{site.Id}}","name":"A"}]}""", ReadSites);
    await RejectSaved<JsonException>($$"""{"sites":[{"id":"{{site.Id}}","name":null,"meshDomainId":null}]}""", ReadSites);
    await RejectSaved<JsonException>($$"""{"rooms":[{"id":"{{room.Id}}","id":"{{site.Id}}","siteId":"{{site.Id}}","name":"A"}]}""", ReadRooms);
    await RejectSaved<ArgumentException>("""{"rooms":[]}""", client => client.GetRoomsAsync(Guid.Empty));
}

static HttpClient FixtureHub(string body) => new(new SavedResponse(body)) { BaseAddress = new Uri("https://hub.test") };

static async Task RejectSaved<TError>(string body, Func<ClassroomClient, Task> read) where TError : Exception
{
    using var hub = FixtureHub(body);
    try { await read(new ClassroomClient(hub)); }
    catch (TError) { return; }
    throw new InvalidOperationException("Mijoz yaroqsiz so‘rovni yoki javobni qabul qildi.");
}

sealed class SavedResponse(string body) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        });
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(SessionProfile))]
[JsonSerializable(typeof(Site[]))]
[JsonSerializable(typeof(Room[]))]
[JsonSerializable(typeof(Lesson))]
[JsonSerializable(typeof(ClassroomCommand))]
[JsonSerializable(typeof(RoomEventsPage))]
internal partial class ProbeJson : JsonSerializerContext;
