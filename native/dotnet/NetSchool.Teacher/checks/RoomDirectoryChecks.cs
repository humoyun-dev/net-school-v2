using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using NetSchool.Client;
using NetSchool.Teacher;

internal static class RoomDirectoryChecks
{
    public static async Task RunAsync()
    {
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        var unnamedSite = Guid.NewGuid();
        var staffOnly = Guid.NewGuid();
        var rooms = new[]
        {
            new Room(Guid.NewGuid(), a, "Аудитория\t101"),
            new Room(Guid.NewGuid(), a, "Аудитория 101"),
            new Room(Guid.NewGuid(), b, "O‘zbek tili"),
            new Room(Guid.NewGuid(), unnamedSite, "Biologiya")
        };
        var extra = new Room(Guid.NewGuid(), a, "Xodim xonasi");
        var legacy = Guid.NewGuid();
        var sites = new[] { new Site(a, "Sharq\nbinosi", null), new Site(b, "Sharq binosi", ""), new Site(staffOnly, "C", null) };
        var me = new SessionProfile(new(Guid.NewGuid(), "teacher", "Sinov", false), Guid.NewGuid(),
            [new("teacher", a), new("teacher", b), new("teacher", unnamedSite), new("it_support", a), new("it_support", staffOnly)],
            [..rooms.Select(r => r.Id), legacy]);

        const string directory = "/api/v1/sites";
        static string PathFor(Guid site) => $"{directory}/{site:D}/rooms";
        var paths = new List<string>();
        HttpResponseMessage Directory(string path)
        {
            paths.Add(path);
            if (path == directory) return Json(new { sites });
            var scoped = rooms.Append(extra).Where(r => PathFor(r.SiteId) == path).ToArray();
            if (scoped.Length == 0) throw new Exception($"Kutilmagan so‘rov: {path}");
            return Json(new { rooms = scoped });
        }
        using var http = Client(path => Task.FromResult(Directory(path)));
        var hub = new ClassroomClient(http);
        Check((await hub.GetSitesAsync())[0].Name == sites[0].Name &&
            (await hub.GetRoomsAsync(a))[0].Name == rooms[0].Name, "DTO dagi nom o‘zgardi.");
        paths.Clear();
        var choices = await AssignedRoom.LoadAsync(hub, me, default);
        Check(paths.SequenceEqual([directory, PathFor(a), PathFor(b), PathFor(unnamedSite)]) &&
            choices.Select(r => r.Id).SequenceEqual(me.RoomIds), "O‘qituvchining xona yoki filial doirasi buzildi.");
        Check(choices[0].Label == $"Sharq binosi ({a:D}) · Аудитория 101 ({rooms[0].Id:D})" &&
            choices[1].Label == $"Sharq binosi ({a:D}) · Аудитория 101 ({rooms[1].Id:D})" &&
            choices[2].Label == $"Sharq binosi ({b:D}) · O‘zbek tili", "Bir xil nomlar yoki Unicode xato ko‘rsatildi.");
        Check(choices[3].Label == $"Filial ID: {unnamedSite:D} · Biologiya" &&
            choices[4] == new AssignedRoom(legacy, null, $"Xona ID: {legacy:D}"), "Katalogda yo‘q yozuvning ID si yo‘qoldi.");

        var lesson = new Lesson(Guid.NewGuid(), a, rooms[0].Id, me.User.Id, null, "active",
            DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddHours(1), null, null, []);
        Check(choices[0].Matches(me, lesson) && !choices[1].Matches(me, lesson) &&
            !choices[0].Matches(me, lesson with { SiteId = b }) &&
            !choices[0].Matches(me with { RoomIds = [] }, lesson) &&
            choices[4].Matches(me, lesson with { RoomId = legacy }) &&
            !choices[4].Matches(me, lesson with { RoomId = legacy, SiteId = staffOnly }), "Dars xona yoki filialga bog‘lanmadi.");

        paths.Clear();
        foreach (var account in new[] { me with { Assignments = [new("it_support", a)] },
            me with { RoomIds = [] }, me with { User = me.User with { MustChangePassword = true } } })
            Check((await AssignedRoom.LoadAsync(hub, account, default)).Length == 0 && paths.Count == 0,
                "Doirasiz hisobga xona ko‘rsatildi.");

        foreach (var status in new[] { HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden, HttpStatusCode.ServiceUnavailable })
        {
            bool fail = true;
            using var failing = Client(path => Task.FromResult(path == PathFor(b) && fail
                ? Json(new { error = new { code = "test_error", message = "Sinov" } }, status) : Directory(path)));
            var retryHub = new ClassroomClient(failing);
            try { await AssignedRoom.LoadAsync(retryHub, me, default); throw new Exception("HTTP xatosida ro‘yxat ko‘rsatildi."); }
            catch (HubRequestException ex) when (ex.StatusCode == status) { }
            if (status == HttpStatusCode.ServiceUnavailable)
            {
                fail = false;
                Check((await AssignedRoom.LoadAsync(retryHub, me, default)).SequenceEqual(choices), "Qayta yuklash ishlamadi.");
            }
        }

        foreach (var invalid in new[] { rooms[0], rooms[0] with { SiteId = b } })
        {
            using var failing = Client(path => Task.FromResult(path == PathFor(b) ? Json(new { rooms = new[] { invalid } }) : Directory(path)));
            try { await AssignedRoom.LoadAsync(new ClassroomClient(failing), me, default); throw new Exception("Zid filial ID si qabul qilindi."); }
            catch (InvalidDataException) { }
        }
        using var malformed = Client(path => Task.FromResult(path == directory ? Json(new { sites = "?" }) : Directory(path)));
        try { await AssignedRoom.LoadAsync(new ClassroomClient(malformed), me, default); throw new Exception("Yaroqsiz javob qabul qilindi."); }
        catch (JsonException) { }

        using var cancelled = new CancellationTokenSource();
        var pending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var slow = Client(async path =>
        {
            if (path == PathFor(unnamedSite))
            {
                pending.SetResult();
                await resume.Task;
            }
            return Directory(path);
        });
        var late = AssignedRoom.LoadAsync(new ClassroomClient(slow), me, cancelled.Token);
        try { await pending.Task.WaitAsync(TimeSpan.FromSeconds(2)); }
        finally { cancelled.Cancel(); resume.SetResult(); }
        try { await late.WaitAsync(TimeSpan.FromSeconds(2)); throw new Exception("Bekor qilingan so‘rov tanlovni qayta tikladi."); }
        catch (OperationCanceledException) { }
        Console.WriteLine("Filial va xona doirasi, bir qatorli nomlar, ID, eski javob, bekor qilish va qayta yuklash tekshirildi.");
    }

    private static void Check(bool condition, string error)
    {
        if (!condition) throw new Exception(error);
    }

    private static HttpResponseMessage Json<T>(T data, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = JsonContent.Create(data) };

    private static HttpClient Client(Func<string, Task<HttpResponseMessage>> reply) =>
        new(new Handler(reply)) { BaseAddress = new Uri("https://hub.test") };

    private sealed class Handler(Func<string, Task<HttpResponseMessage>> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) =>
            reply(request.RequestUri!.AbsolutePath);
    }
}
