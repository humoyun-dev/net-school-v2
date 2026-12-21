using System.Net;
using System.Net.Http.Json;
using NetSchool.Client;
using NetSchool.Teacher;

internal static class HelpRequestChecks
{
    internal static async Task RunAsync()
    {
        var room = new AssignedRoom(Guid.NewGuid(), Guid.NewGuid(), "Filial · 101");
        var teacher = new SessionUser(Guid.NewGuid(), "teacher", "O‘qituvchi", false);
        var account = new SessionProfile(teacher, Guid.NewGuid(), [new("teacher", room.SiteId)], [room.Id]);
        var at = DateTimeOffset.UtcNow;
        var device = Guid.NewGuid();
        var lesson = new Lesson(Guid.NewGuid(), room.SiteId!.Value, room.Id, teacher.Id, "Dars", "active",
            at, at.AddMinutes(45), null, null, [device, Guid.NewGuid()]);
        var request = new ClassroomHelpRequest(Guid.NewGuid(), lesson.Id, device, at, null, null);
        var target = new HelpRequestSelection(account.OrganizationId, teacher.Id, room, lesson.SiteId, lesson.Id, request);
        var open = new RoomSnapshot(lesson, [], [], [request]);
        // Qurilma o‘sha bo‘lsa ham, keyingi so‘rov mustaqil satr.
        var replacement = request with { Id = Guid.NewGuid(), RaisedAt = at.AddSeconds(2) };
        var updated = open with { HelpRequests = [replacement] };

        using var fake = new HelpHub(account, room.Id, request.Id, open, updated);
        using var http = new HttpClient(fake) { BaseAddress = new Uri("https://hub.test") };
        var hub = new ClassroomClient(http);
        bool selected = true;
        Task<(SessionProfile, RoomSnapshot)> Clear() => target.ClearAsync(hub, () => selected, default);
        var (_, fresh) = await Clear();
        Check(fake.Deletes == 1 && fresh.HelpRequests.Single() == replacement);

        fake.Set(account, updated);
        await Reject<InvalidDataException>(Clear);
        Check(fake.Deletes == 0);
        foreach (var changed in new[] { account with { User = teacher with { Id = Guid.NewGuid() } },
            account with { OrganizationId = Guid.NewGuid() }, account with { RoomIds = [] },
            account with { Assignments = [new("teacher", Guid.NewGuid())] } })
        {
            fake.Set(changed, open);
            await Reject<InvalidDataException>(Clear);
            Check(fake.Deletes == 0);
        }

        var otherOwner = open with { Lesson = lesson with { TeacherUserId = Guid.NewGuid() } };
        fake.Set(account, otherOwner);
        var readable = await HelpRequestSelection.ReadRoomAsync(hub, account.OrganizationId, teacher.Id, room, default);
        Check(readable.Snapshot.HelpRequests.Single() == request);
        foreach (var changed in new[] { otherOwner, open with { Lesson = null, HelpRequests = [] },
            open with { Lesson = lesson with { RoomId = Guid.NewGuid() } },
            open with { Lesson = lesson with { SiteId = Guid.NewGuid() } },
            open with { Lesson = lesson with { Id = Guid.NewGuid() }, HelpRequests = [] },
            open with { HelpRequests = [request with { DeviceId = lesson.DeviceIds[1] }] },
            open with { HelpRequests = [request with { RaisedAt = at.AddMinutes(1) }] } })
        {
            fake.Set(account, changed);
            await Reject<InvalidDataException>(Clear);
            Check(fake.Deletes == 0);
        }

        fake.Set(account, open);
        fake.OnRead = () => selected = false;
        await Reject<InvalidDataException>(Clear);
        Check(fake.Deletes == 0);
        selected = true;
        fake.Set(account, open);
        fake.DeleteStatus = HttpStatusCode.Forbidden;
        await Reject<HubRequestException>(Clear);
        Check(fake.Deletes == 1);
        fake.Set(account, open);
        fake.After = open;
        await Reject<InvalidDataException>(Clear);
        Check(fake.Deletes == 1);
        fake.Set(account, open);
        fake.After = open with { Lesson = null, HelpRequests = [] };
        await Reject<InvalidDataException>(Clear);
        Check(fake.Deletes == 1);
        fake.Set(account, open);
        fake.OnDelete = () => selected = false;
        await Reject<InvalidDataException>(Clear);
        Check(fake.Deletes == 1);
        selected = true;
        fake.Set(account, open);
        fake.OnDelete = () => throw new HttpRequestException("Hub javobi uzildi.");
        await Reject<HttpRequestException>(Clear);
        Check(fake.Deletes == 1);
        fake.Set(account, open);
        fake.OnDelete = () => fake.SessionExpired = true;
        await Reject<HubRequestException>(Clear);
        Check(fake.Deletes == 1);
        Console.WriteLine("Yordam so‘rovi: dars egasi, aniq satr, yangilangan ro‘yxat va noaniq natija tekshirildi.");
    }

    private static void Check(bool ok)
    {
        if (!ok) throw new Exception("Ochiq so‘rov yoki DELETE soni kutilganiga mos kelmadi.");
    }

    private static async Task Reject<T>(Func<Task<(SessionProfile, RoomSnapshot)>> action) where T : Exception
    {
        try { await action(); }
        catch (T) { return; }
        throw new Exception($"Kutilgan yordam so‘rovi xatosi qaytmadi: {typeof(T).Name}");
    }

    private sealed class HelpHub(SessionProfile account, Guid room, Guid id, RoomSnapshot initial, RoomSnapshot after)
        : HttpMessageHandler
    {
        private SessionProfile me = account;
        private RoomSnapshot current = initial;
        internal RoomSnapshot After = after;
        internal int Deletes;
        internal bool SessionExpired;
        internal HttpStatusCode DeleteStatus = HttpStatusCode.NoContent;
        internal Action? OnRead, OnDelete;

        internal void Set(SessionProfile nextAccount, RoomSnapshot next)
        {
            me = nextAccount;
            current = next;
            Deletes = 0;
            SessionExpired = false;
            DeleteStatus = HttpStatusCode.NoContent;
            OnRead = OnDelete = null;
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            var path = request.RequestUri!.PathAndQuery;
            HttpResponseMessage Json(object body, HttpStatusCode status = HttpStatusCode.OK) =>
                new(status) { Content = JsonContent.Create(body) };
            var error = new { error = new { code = "test_error", message = "Sinov" } };
            if (request.Method == HttpMethod.Get && path == "/api/v1/me")
                return Task.FromResult(SessionExpired ? Json(error, HttpStatusCode.Unauthorized) : Json(me));
            if (request.Method == HttpMethod.Get && path == $"/api/v1/events?roomId={room:D}")
            {
                OnRead?.Invoke();
                return Task.FromResult(Json(new RoomEventsPage("0", true, [], current)));
            }
            if (request.Method == HttpMethod.Delete && path == $"/api/v1/help-requests/{id:D}")
            {
                Deletes++;
                current = After;
                OnDelete?.Invoke();
                return Task.FromResult(DeleteStatus == HttpStatusCode.NoContent ? new(DeleteStatus) : Json(error, DeleteStatus));
            }
            throw new Exception($"Kutilmagan so‘rov: {request.Method} {path}");
        }
    }
}
