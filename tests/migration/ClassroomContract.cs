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
        if (item.TryGetProperty("help", out var help))
        {
            if (help.GetString() != "clear" || path.Split('/') is not ["", "api", "v1", "help-requests", var helpId])
                throw new InvalidDataException("Yordam so‘rovini yopish manzili xato.");
            await client.ClearHelpRequestAsync(Guid.Parse(helpId));
            http = 204;
            body = null;
        }
        else if (path == "/api/v1/me")
            body = JsonSerializer.SerializeToNode(await client.GetSessionAsync(), ProbeJson.Default.SessionProfile);
        else if (path == "/api/v1/sites")
            body = SitesBody(await client.GetSitesAsync());
        else if (path.Split('/') is ["", "api", "v1", "sites", var site, "rooms"])
            body = RoomsBody(await client.GetRoomsAsync(Guid.Parse(site)));
        else if (path.Split('/') is ["", "api", "v1", "rooms", var rosterRoom, "devices"])
            body = DevicesBody(await client.GetRoomDevicesAsync(Guid.Parse(rosterRoom)));
        else if (path.Split('/') is ["", "api", "v1", "rooms", var room, "lessons", "active"])
        {
            var roomId = Guid.Parse(room);
            var lesson = await client.GetActiveLessonAsync(roomId);
            body = new JsonObject { ["lesson"] = JsonSerializer.SerializeToNode(lesson, ProbeJson.Default.Lesson) };
        }
        else if (item.TryGetProperty("lifecycle", out var lifecycle))
        {
            var key = lifecycle.GetProperty("requestId").GetGuid();
            var actionName = lifecycle.GetProperty("action").GetString();
            Lesson lesson;
            if (actionName == "start" && path.Split('/') is ["", "api", "v1", "rooms", var targetRoom, "lessons"])
            {
                var title = lifecycle.TryGetProperty("title", out var value) ? value.GetString() : null;
                int? minutes = lifecycle.TryGetProperty("durationMinutes", out var duration) ? duration.GetInt32() : null;
                lesson = await client.StartLessonAsync(Guid.Parse(targetRoom), title, minutes, key);
                http = 201;
            }
            else if (actionName == "end" && path.Split('/') is ["", "api", "v1", "lessons", var targetLesson, "end"])
                lesson = await client.EndLessonAsync(Guid.Parse(targetLesson), key);
            else throw new InvalidDataException("Dars amali so‘rov manziliga mos kelmadi.");
            body = JsonSerializer.SerializeToNode(lesson, ProbeJson.Default.Lesson);
        }
        else if (path.Split('/') is ["", "api", "v1", "lessons", var overlayLesson, "commands"] && item.TryGetProperty("overlay", out var overlay))
        {
            var key = overlay.GetProperty("requestId").GetGuid();
            Guid[]? targets = overlay.TryGetProperty("targetDeviceIds", out var ids)
                ? ids.EnumerateArray().Select(id => id.GetGuid()).ToArray() : null;
            var lessonGuid = Guid.Parse(overlayLesson);
            var result = overlay.GetProperty("action").GetString() switch
            {
                "lock" => await client.LockAsync(lessonGuid, overlay.TryGetProperty("message", out var text) ? text.GetString() : null, targets, key),
                "unlock" => await client.UnlockAsync(lessonGuid, targets, key),
                _ => throw new InvalidDataException("Overlay amali noma’lum.")
            };
            body = JsonSerializer.SerializeToNode(result, ProbeJson.Default.ClassroomCommand);
            http = 202;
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
        else if (item.TryGetProperty("events", out var events))
        {
            // Long-poll: after va wait bilan (wait > 0 bo‘lsa hub yangi hodisani kutadi).
            var page = await client.GetRoomEventsAsync(events.GetProperty("roomId").GetGuid(),
                events.TryGetProperty("after", out var cursor) ? cursor.GetString() : null,
                events.TryGetProperty("wait", out var wait) ? wait.GetInt32() : 0);
            body = JsonSerializer.SerializeToNode(page, ProbeJson.Default.RoomEventsPage);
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
await CheckRosterAsync();
await CheckLessonWritesAsync();
await CheckCommandWritesAsync();
await CheckHelpAsync();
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

static JsonObject DevicesBody(RoomDevice[] devices) => new() { ["devices"] = JsonSerializer.SerializeToNode(devices, ProbeJson.Default.RoomDeviceArray) };

static async Task CheckRosterAsync()
{
    var room = Guid.NewGuid();
    var site = Guid.NewGuid();
    const string time = "2024-02-29T18:40:29.123456789+05:00";
    var caps = JsonNode.Parse("""{"protocolVersion":1,"os":"linux","architecture":"arm64","desktopSession":"wayland","capabilities":{"future.some_feature":{"state":"degraded","reason":"sinov"}}}""");
    JsonObject Device(string presence, string agent) => new() {
        ["id"] = Guid.NewGuid(), ["siteId"] = site, ["roomId"] = room,
        ["hostname"] = "  A\tB\n101!  ", ["enrolledAt"] = time, ["agent"] = agent,
        ["companion"] = new JsonObject { ["presence"] = presence, ["lastHeartbeatAt"] = presence == "never" ? null : time },
        ["capabilities"] = caps!.DeepClone()
    };
    var first = Device("online", "offline");
    var second = Device("never", "unbound");
    second["helperVersion"] = null;
    second["capabilities"] = null;
    var third = Device("stale", "unknown");
    third["helperVersion"] = "v1.0-local";
    var body = new JsonObject { ["devices"] = new JsonArray(first, second, third, Device("online", "online")) };
    Task<RoomDevice[]> Read(ClassroomClient client) => client.GetRoomDevicesAsync(room);
    using (var hub = FixtureHub(body.ToJsonString()))
    {
        var rows = await Read(new ClassroomClient(hub));
        if (!JsonNode.DeepEquals(body, DevicesBody(rows)) || rows[0].HasHelperVersion || rows[0].HelperVersion != null ||
            !rows[1].HasHelperVersion || rows[1].HelperVersion != null || rows[2].HelperVersion != "v1.0-local")
            throw new InvalidOperationException("Xona ro‘yxati yoki ixtiyoriy helper maydoni o‘zgardi.");
    }
    using (var hub = FixtureHub("""{"devices":[]}"""))
        if ((await Read(new ClassroomClient(hub))).Length != 0) throw new InvalidOperationException("Xona bo‘sh bo‘lishi kerak.");
    Task Bad<T>(Action<JsonObject> change) where T : Exception
    {
        var copy = body.DeepClone().AsObject();
        change(copy["devices"]![1]!.AsObject());
        return RejectSaved<T>(copy.ToJsonString(), Read);
    }
    await Bad<InvalidDataException>(d => d["id"] = first["id"]!.DeepClone());
    await Bad<InvalidDataException>(d => d["id"] = Guid.Empty);
    await Bad<InvalidDataException>(d => d["siteId"] = Guid.Empty);
    await Bad<InvalidDataException>(d => d["siteId"] = Guid.NewGuid());
    await Bad<InvalidDataException>(d => d["roomId"] = Guid.NewGuid());
    await Bad<JsonException>(d => d["roomId"] = null);
    await Bad<InvalidDataException>(d => d["agent"] = "stale");
    await Bad<InvalidDataException>(d => d["companion"]!["presence"] = "offline");
    await Bad<InvalidDataException>(d => d["enrolledAt"] = "2023-02-29T12:00:00Z");
    await Bad<InvalidDataException>(d => d["companion"]!["lastHeartbeatAt"] = "2024-02-29T12:00:00");
    await Bad<InvalidDataException>(d => d["helperVersion"] = 123);
    await Bad<InvalidDataException>(d => d["capabilities"] = new JsonArray());
    await Bad<JsonException>(d => d.Remove("capabilities"));
    await Bad<JsonException>(d => d["companion"] = null);
    await RejectSaved<InvalidDataException>("""{"devices":[null]}""", Read);
    await RejectSaved<ArgumentException>("""{"devices":[]}""", c => c.GetRoomDevicesAsync(Guid.Empty));
}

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

static async Task CheckLessonWritesAsync()
{
    var room = Guid.NewGuid();
    var key = Guid.NewGuid();
    var now = DateTimeOffset.Parse("2026-12-01T10:00:00Z");
    var active = new Lesson(Guid.NewGuid(), Guid.NewGuid(), room, Guid.NewGuid(), "Dars", "active",
        now, now.AddMinutes(5), null, null, [Guid.NewGuid()]);
    var ended = active with { Status = "ended", EndedAt = now.AddMinutes(2), EndReason = "teacher" };
    var startPath = $"/api/v1/rooms/{room:D}/lessons";
    var endPath = $"/api/v1/lessons/{active.Id:D}/end";
    Task<Lesson> Start(ClassroomClient c) => c.StartLessonAsync(room, " \uFEFFDars\t", 5, key);
    Task<Lesson> End(ClassroomClient c) => c.EndLessonAsync(active.Id, key);
    static string Json(Lesson lesson) => JsonSerializer.Serialize(lesson, ProbeJson.Default.Lesson);

    async Task CheckPost(string path, string payload, HttpStatusCode status, Lesson expected, Func<ClassroomClient, Task<Lesson>> write)
    {
        var handler = new SavedResponse(Json(expected), status, async (request, ct) =>
        {
            if (request.Method != HttpMethod.Post || request.RequestUri != new Uri("https://hub.test" + path) ||
                request.Headers.GetValues("Origin").Single() != "https://hub.test" ||
                request.Headers.GetValues("Idempotency-Key").Single() != key.ToString("D") ||
                request.Content?.Headers.ContentType?.MediaType != "application/json" ||
                !JsonNode.DeepEquals(JsonNode.Parse(payload), JsonNode.Parse(await request.Content.ReadAsStringAsync(ct))))
                throw new InvalidDataException("Dars so‘rovining manzili, sarlavhasi yoki JSON tanasi mos kelmadi.");
        });
        using var hub = new HttpClient(handler) { BaseAddress = new Uri("https://hub.test") };
        if (Json(await write(new ClassroomClient(hub))) != Json(expected))
            throw new InvalidOperationException("Dars javobi to‘liq qaytmadi.");
    }
    await CheckPost(startPath, """{"durationMinutes":5,"title":"Dars"}""", HttpStatusCode.Created, active, Start);
    await CheckPost(startPath, """{"durationMinutes":480}""", HttpStatusCode.Created,
        active with { Title = null, ScheduledEndAt = now.AddMinutes(480) }, c => c.StartLessonAsync(room, null, 480, key));
    await CheckPost(startPath, "{}", HttpStatusCode.Created, active with { Title = null, ScheduledEndAt = now.AddMinutes(90) },
        c => c.StartLessonAsync(room, null, null, key));
    await CheckPost(startPath, """{"title":"Dars"}""", HttpStatusCode.Created, active with { ScheduledEndAt = now.AddMinutes(90) },
        c => c.StartLessonAsync(room, "\uFEFFDars ", null, key));
    await CheckPost(endPath, "{}", HttpStatusCode.OK, ended, End);
    await CheckPost(endPath, "{}", HttpStatusCode.OK, ended with { EndReason = "admin" }, End);

    await RejectSaved<InvalidDataException>(Json(active with { RoomId = Guid.NewGuid() }), Start, HttpStatusCode.Created);
    await RejectSaved<InvalidDataException>(Json(active with { Title = " Dars " }), Start, HttpStatusCode.Created);
    await RejectSaved<InvalidDataException>(Json(active with { ScheduledEndAt = now.AddMinutes(6) }), Start, HttpStatusCode.Created);
    await RejectSaved<InvalidDataException>(Json(ended), Start, HttpStatusCode.Created);
    await RejectSaved<InvalidDataException>(Json(active), Start); // Boshlash faqat 201 bilan tasdiqlanadi.
    await RejectSaved<JsonException>("{}", Start, HttpStatusCode.Created);
    await RejectSaved<InvalidDataException>(Json(ended with { Id = Guid.NewGuid() }), End);
    await RejectSaved<InvalidDataException>(Json(active), End);
    await RejectSaved<InvalidDataException>(Json(ended with { EndedAt = null }), End);
    await RejectSaved<ArgumentException>("{}", c => c.StartLessonAsync(Guid.Empty, null, 30, key));
    await RejectSaved<ArgumentException>("{}", c => c.StartLessonAsync(room, null, 30, Guid.Empty));
    await RejectSaved<ArgumentException>("{}", c => c.EndLessonAsync(Guid.Empty, key));
    await RejectSaved<ArgumentException>("{}", c => c.EndLessonAsync(active.Id, Guid.Empty));
    foreach (var minutes in new[] { 4, 481 })
        await RejectSaved<ArgumentOutOfRangeException>("{}", c => c.StartLessonAsync(room, null, minutes, key));
    await RejectSaved<ArgumentOutOfRangeException>("{}", c => c.StartLessonAsync(room, new string('a', 101), 30, key));

    const string forbidden = """{"error":{"code":"scope_denied","message":"Not allowed","correlationId":"qa-end"}}""";
    using var denied = new HttpClient(new SavedResponse(forbidden, HttpStatusCode.Forbidden)) { BaseAddress = new Uri("https://hub.test") };
    try { await End(new ClassroomClient(denied)); }
    catch (HubRequestException ex) when (ex.StatusCode == HttpStatusCode.Forbidden && ex.Code == "scope_denied" && ex.CorrelationId == "qa-end") { return; }
    throw new InvalidOperationException("Darsni yopishdagi ruxsat xatosi saqlanmadi.");
}

static async Task CheckCommandWritesAsync()
{
    var lesson = Guid.NewGuid();
    var key = Guid.NewGuid();
    Guid first = Guid.NewGuid(), second = Guid.NewGuid();
    var now = DateTimeOffset.Parse("2026-12-01T10:00:00Z");
    var path = $"/api/v1/lessons/{lesson:D}/commands";
    ClassroomCommand Reply(string type, params Guid[] devices) => new(Guid.NewGuid(), lesson, type, "1", now, now.AddMinutes(1),
        devices.Select(d => new CommandTarget(d, "pending", null, now)).ToArray(), new() { ["pending"] = devices.Length });
    async Task CheckPost(string payload, ClassroomCommand reply, Func<ClassroomClient, Task<ClassroomCommand>> write)
    {
        var handler = new SavedResponse(JsonSerializer.Serialize(reply, ProbeJson.Default.ClassroomCommand), HttpStatusCode.Accepted, async (request, ct) =>
        {
            if (request.Method != HttpMethod.Post || request.RequestUri != new Uri("https://hub.test" + path) ||
                request.Headers.GetValues("Origin").Single() != "https://hub.test" ||
                request.Headers.GetValues("Idempotency-Key").Single() != key.ToString("D") ||
                request.Content?.Headers.ContentType?.MediaType != "application/json" ||
                !JsonNode.DeepEquals(JsonNode.Parse(payload), JsonNode.Parse(await request.Content.ReadAsStringAsync(ct))))
                throw new InvalidDataException("Buyruq so‘rovining manzili, sarlavhasi yoki JSON tanasi mos kelmadi.");
        });
        using var hub = new HttpClient(handler) { BaseAddress = new Uri("https://hub.test") };
        if (JsonSerializer.Serialize(await write(new ClassroomClient(hub)), ProbeJson.Default.ClassroomCommand) !=
            JsonSerializer.Serialize(reply, ProbeJson.Default.ClassroomCommand))
            throw new InvalidOperationException("Buyruq javobi to‘liq qaytmadi.");
    }
    Task<ClassroomCommand> Lock(ClassroomClient c, string? text, Guid[]? targets) => c.LockAsync(lesson, text, targets, key);
    await CheckPost("""{"type":"overlay.lock","payload":{}}""", Reply("overlay.lock", first, second), c => Lock(c, null, null));
    await CheckPost("""{"type":"overlay.lock","payload":{}}""", Reply("overlay.lock", first), c => Lock(c, " \uFEFF\t ", null));
    await CheckPost("""{"type":"overlay.lock","payload":{"message":"Diqqat"}}""", Reply("overlay.lock", first, second), c => Lock(c, "  Diqqat\n", null));
    await CheckPost("""{"type":"overlay.lock","payload":{"message":"Diqqat"},"targetDeviceIds":["%s"]}""".Replace("%s", second.ToString("D")),
        Reply("overlay.lock", second), c => Lock(c, "Diqqat", [second]));
    await CheckPost("""{"type":"overlay.unlock","payload":{}}""", Reply("overlay.unlock", first, second), c => c.UnlockAsync(lesson, null, key));
    await CheckPost("""{"type":"overlay.unlock","payload":{},"targetDeviceIds":["%s","%t"]}""".Replace("%s", first.ToString("D")).Replace("%t", second.ToString("D")),
        Reply("overlay.unlock", second, first), c => c.UnlockAsync(lesson, [first, second], key));

    static string Json(ClassroomCommand command) => JsonSerializer.Serialize(command, ProbeJson.Default.ClassroomCommand);
    // Boshqa dars, boshqa tur yoki boshqa qurilmaga ketgan javob qabul qilinmaydi.
    await RejectSaved<InvalidDataException>(Json(Reply("overlay.lock", first) with { LessonId = Guid.NewGuid() }), c => Lock(c, null, null), HttpStatusCode.Accepted);
    await RejectSaved<InvalidDataException>(Json(Reply("overlay.unlock", first)), c => Lock(c, null, null), HttpStatusCode.Accepted);
    await RejectSaved<InvalidDataException>(Json(Reply("overlay.lock", first, second)), c => Lock(c, null, [first]), HttpStatusCode.Accepted);
    await RejectSaved<InvalidDataException>(Json(Reply("overlay.lock", first)), c => Lock(c, null, null)); // faqat 202
    await RejectSaved<JsonException>("{}", c => Lock(c, null, null), HttpStatusCode.Accepted);
    await RejectSaved<ArgumentOutOfRangeException>("{}", c => Lock(c, new string('a', 201), null));
    await RejectSaved<ArgumentException>("{}", c => Lock(c, null, []));
    await RejectSaved<ArgumentException>("{}", c => Lock(c, null, [first, first]));
    await RejectSaved<ArgumentException>("{}", c => Lock(c, null, [Guid.Empty]));
    await RejectSaved<ArgumentException>("{}", c => Lock(c, null, Enumerable.Range(0, 201).Select(_ => Guid.NewGuid()).ToArray()));
    await RejectSaved<ArgumentException>("{}", c => c.LockAsync(Guid.Empty, null, null, key));
    await RejectSaved<ArgumentException>("{}", c => c.UnlockAsync(lesson, null, Guid.Empty));

    // Long-poll: wait faqat after bilan va 0–25 oralig‘ida; so‘rovga &wait=25 qo‘shiladi.
    var room = Guid.NewGuid();
    var page = JsonSerializer.Serialize(new RoomEventsPage("9", false, []), ProbeJson.Default.RoomEventsPage);
    var poll = new SavedResponse(page, HttpStatusCode.OK, (request, _) =>
    {
        if (request.RequestUri != new Uri($"https://hub.test/api/v1/events?roomId={room:D}&after=9&wait=25"))
            throw new InvalidDataException("Long-poll manzili xato.");
        return Task.CompletedTask;
    });
    using (var hub = new HttpClient(poll) { BaseAddress = new Uri("https://hub.test") })
        if ((await new ClassroomClient(hub).GetRoomEventsAsync(room, "9", 25)).Cursor != "9")
            throw new InvalidOperationException("Long-poll javobi o‘zgardi.");
    await RejectSaved<ArgumentOutOfRangeException>(page, c => c.GetRoomEventsAsync(room, "9", 26));
    await RejectSaved<ArgumentException>(page, c => c.GetRoomEventsAsync(room, null, 5));
}

static async Task CheckHelpAsync()
{
    var room = Guid.NewGuid();
    var device = Guid.NewGuid();
    var other = Guid.NewGuid();
    var now = DateTimeOffset.Parse("2026-12-01T10:00:00+05:00");
    var lesson = new Lesson(Guid.NewGuid(), Guid.NewGuid(), room, Guid.NewGuid(), null, "active",
        now, now.AddHours(1), null, null, [device, other]);
    var help = new ClassroomHelpRequest(Guid.NewGuid(), lesson.Id, device, now.AddMinutes(2), null, null);
    var second = help with { Id = Guid.NewGuid(), DeviceId = other, RaisedAt = now.AddMinutes(3) };
    static JsonObject Page(Lesson? current, params ClassroomHelpRequest[] open) =>
        JsonSerializer.SerializeToNode(new RoomEventsPage("7", true, [], new(current, [], [], open)),
            ProbeJson.Default.RoomEventsPage)!.AsObject();
    Task<RoomEventsPage> Read(ClassroomClient c) => c.GetRoomEventsAsync(room);
    using (var hub = FixtureHub(Page(lesson, help, second).ToJsonString()))
    {
        var page = await Read(new ClassroomClient(hub));
        if (page.Snapshot == null || !page.Snapshot.HelpRequests.SequenceEqual([help, second]))
            throw new InvalidOperationException("Ochiq yordam so‘rovlari to‘liq yoki asl tartibda qaytmadi.");
    }
    var duplicateField = Page(lesson, help).ToJsonString().Replace("\"clearReason\":null",
        "\"clearReason\":\"teacher\",\"clearReason\":null", StringComparison.Ordinal);
    await RejectSaved<JsonException>(duplicateField, Read);
    foreach (var bad in new[] { Page(null, help), Page(lesson with { RoomId = Guid.NewGuid() }, help),
        Page(lesson with { Status = "ended" }, help), Page(lesson with { DeviceIds = [device, device] }, help),
        Page(lesson with { DeviceIds = [device, Guid.Empty] }, help), Page(lesson, help with { LessonId = Guid.NewGuid() }),
        Page(lesson, help with { Id = Guid.Empty }), Page(lesson, help with { LessonId = Guid.Empty }),
        Page(lesson, help with { DeviceId = Guid.Empty }), Page(lesson, help with { DeviceId = Guid.NewGuid() }),
        Page(lesson, help with { ClearedAt = now }), Page(lesson, help with { ClearReason = "teacher" }),
        Page(lesson, help, second with { Id = help.Id }), Page(lesson, help, second with { DeviceId = device }) })
        await RejectSaved<InvalidDataException>(bad.ToJsonString(), Read);

    var malformed = Page(lesson, help);
    var entry = malformed["snapshot"]!["helpRequests"]![0]!.AsObject();
    foreach (var stamp in new[] { "xato", "2026-12-01", "2026-12-01T10:02:00", "2026-12-01T10:02:00+05" })
    {
        entry["raisedAt"] = stamp;
        await RejectSaved<JsonException>(malformed.ToJsonString(), Read);
    }
    entry["raisedAt"] = help.RaisedAt;
    entry.Remove("clearedAt");
    await RejectSaved<JsonException>(malformed.ToJsonString(), Read);
    malformed["snapshot"]!["helpRequests"]![0] = null;
    await RejectSaved<InvalidDataException>(malformed.ToJsonString(), Read);

    var handler = new SavedResponse("", HttpStatusCode.NoContent, (request, _) =>
    {
        if (request.Method != HttpMethod.Delete || request.RequestUri != new Uri($"https://hub.test/api/v1/help-requests/{help.Id:D}") ||
            request.Headers.GetValues("Origin").Single() != "https://hub.test" || request.Content != null ||
            request.Headers.Contains("Idempotency-Key"))
            throw new InvalidDataException("Yordam so‘rovini yopish usuli, manzili, sarlavhasi yoki tanasi xato.");
        return Task.CompletedTask;
    });
    using (var hub = new HttpClient(handler) { BaseAddress = new Uri("https://hub.test") })
        await new ClassroomClient(hub).ClearHelpRequestAsync(help.Id);
    await RejectSaved<ArgumentException>("", c => c.ClearHelpRequestAsync(Guid.Empty));
    await RejectSaved<InvalidDataException>("{}", c => c.ClearHelpRequestAsync(help.Id));
}

static async Task RejectSaved<TError>(string body, Func<ClassroomClient, Task> read, HttpStatusCode status = HttpStatusCode.OK) where TError : Exception
{
    using var hub = new HttpClient(new SavedResponse(body, status)) { BaseAddress = new Uri("https://hub.test") };
    try { await read(new ClassroomClient(hub)); }
    catch (TError) { return; }
    throw new InvalidOperationException("Mijoz yaroqsiz so‘rovni yoki javobni qabul qildi.");
}

sealed class SavedResponse(string body, HttpStatusCode status = HttpStatusCode.OK,
    Func<HttpRequestMessage, CancellationToken, Task>? inspect = null) : HttpMessageHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
    {
        if (inspect != null) await inspect(request, cancellation);
        return new HttpResponseMessage(status) {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        };
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(SessionProfile))]
[JsonSerializable(typeof(Site[]))]
[JsonSerializable(typeof(Room[]))]
[JsonSerializable(typeof(RoomDevice[]))]
[JsonSerializable(typeof(Lesson))]
[JsonSerializable(typeof(ClassroomCommand))]
[JsonSerializable(typeof(RoomEventsPage))]
internal partial class ProbeJson : JsonSerializerContext;
