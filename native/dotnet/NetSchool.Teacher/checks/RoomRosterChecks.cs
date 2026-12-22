using System.Net;
using System.Net.Http.Json;
using NetSchool.Client;
using NetSchool.Teacher;

internal static class RoomRosterChecks
{
    internal static async Task RunAsync()
    {
        var room = new AssignedRoom(Guid.NewGuid(), Guid.NewGuid(), "101");
        var other = new AssignedRoom(Guid.NewGuid(), Guid.NewGuid(), "102");
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var account = new SessionProfile(new(Guid.NewGuid(), "teacher", "O‘qituvchi", false), Guid.NewGuid(),
            [new("teacher", room.SiteId), new("teacher", other.SiteId)], [room.Id, other.Id]);
        using var handler = new RosterHub();
        using var http = new HttpClient(handler) { BaseAddress = new Uri("https://hub.test") };
        var hub = new ClassroomClient(http);
        var roster = new RoomRoster();
        RosterRow[] rows = [];
        string status = "";
        int expired = 0;
        bool current = true;
        Task Read(AssignedRoom selected, Guid? site = null) => roster.RefreshAsync(hub, account, selected, site,
            () => current, (list, message) => { rows = list; status = message; }, () => expired++);

        object Pc(Guid id, string name, string presence, string agent, Guid? site = null) => new
        {
            id, roomId = room.Id, siteId = site ?? room.SiteId, hostname = name, enrolledAt = "2026-11-02T09:00:00Z",
            companion = new { presence, lastHeartbeatAt = presence == "never" ? null : "2026-11-02T09:10:00Z" },
            agent, capabilities = (object?)null
        };
        var devices = new[] { Pc(first,"PC-101","online","unbound"), Pc(second,"PC-101","stale","online"),
            Pc(Guid.NewGuid(),"PC-102","never","unknown"), Pc(Guid.NewGuid(),"PC-103","online","offline") };
        handler.Reply(room.Id, devices);
        await Read(room);
        bool Has(string name, string companion, string agent, Guid? id = null) =>
            rows.Any(r => r.Name == name && r.Companion == companion && r.Agent == agent && (id == null || r.DeviceId == id));
        Check(rows.Length == 4 && Has($"PC-101 ({first:D})","aloqada","bog‘lanmagan", first) &&
            Has($"PC-101 ({second:D})","so‘nggi xabar eskirgan","aloqada", second) &&
            Has("PC-102","hali xabar kelmagan","holati noma’lum") &&
            Has("PC-103","aloqada","aloqada emas"));

        // Mavjud dars shart emas. Eski xona ID si uchun ham qurilmalar bitta ruxsatli filialdan kelishi kerak.
        await Read(room with { SiteId = null });
        Check(rows.Length == 4);
        handler.Reply(room.Id, [Pc(first,"Other","online","online",other.SiteId)]);
        await Read(room);
        Check(rows.Length == 0 && status.Contains("yuklanmadi"));
        await Read(room with { SiteId = null }, room.SiteId);
        Check(rows.Length == 0 && status.Contains("yuklanmadi"));
        handler.Reply(room.Id, [Pc(second,"Outside","online","online",Guid.NewGuid())]);
        await Read(room with { SiteId = null });
        Check(rows.Length == 0 && status.Contains("yuklanmadi"));

        handler.Reply(room.Id, [], HttpStatusCode.ServiceUnavailable);
        await Read(room);
        Check(rows.Length == 0 && status.Contains("yuklanmadi") && expired == 0);
        handler.Reply(room.Id, [], HttpStatusCode.Unauthorized);
        await Read(room);
        Check(expired == 1);
        handler.Reply(other.Id, []);
        await Read(other);
        Check(rows.Length == 0 && status.Contains("biriktirilmagan"));

        // Eski muvaffaqiyat ham, eski 401 ham hozirgi xona yoki sessiya holatini almashtirmaydi.
        foreach (var code in new[] { HttpStatusCode.OK, HttpStatusCode.Unauthorized })
        {
            var delayed = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
            handler.Delay(room.Id, delayed.Task);
            var pending = Read(room);
            Check(!pending.IsCompleted && rows.Length == 0);
            handler.Reply(other.Id, []);
            await Read(other);
            var expected = status;
            delayed.SetResult(RosterHub.Response(devices, code));
            await pending;
            Check(rows.Length == 0 && status == expected && expired == 1);
        }
        var late = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        handler.Delay(room.Id, late.Task);
        var signedOut = Read(room);
        current = false;
        roster.Cancel();
        status = "";
        late.SetResult(RosterHub.Response(devices, HttpStatusCode.OK));
        await signedOut;
        Check(rows.Length == 0 && status == "" && expired == 1);
        Console.WriteLine("Xona kompyuterlari, mustaqil Companion va MeshAgent holatlari, xato va kech javoblar tekshirildi.");
    }

    private static void Check(bool condition)
    {
        if (!condition) throw new Exception("Xona kompyuterlari ro‘yxati kutilgan holatga mos emas.");
    }

    private sealed class RosterHub : HttpMessageHandler
    {
        private Guid room;
        private Func<Task<HttpResponseMessage>>? reply;

        internal static HttpResponseMessage Response(object[] devices, HttpStatusCode code) => new(code)
        {
            Content = code == HttpStatusCode.OK ? JsonContent.Create(new { devices }) :
                JsonContent.Create(new { error = new { code = "test_error", message = "Sinov" } })
        };

        internal void Reply(Guid id, object[] devices, HttpStatusCode code = HttpStatusCode.OK)
        {
            room = id;
            reply = () => Task.FromResult(Response(devices, code));
        }

        internal void Delay(Guid id, Task<HttpResponseMessage> pending)
        {
            room = id;
            reply = () => pending;
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Check(request.Method == HttpMethod.Get && request.RequestUri!.PathAndQuery == $"/api/v1/rooms/{room:D}/devices");
            return reply!();
        }
    }
}
