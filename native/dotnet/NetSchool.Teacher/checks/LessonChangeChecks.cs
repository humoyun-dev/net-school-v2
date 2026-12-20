using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using NetSchool.Client;
using NetSchool.Teacher;

internal static class LessonChangeChecks
{
    public static async Task RunAsync()
    {
        var site = Guid.NewGuid();
        var room = new Room(Guid.NewGuid(), site, "101");
        var teacher = new SessionUser(Guid.NewGuid(), "teacher", "Sinov", false);
        var me = new SessionProfile(teacher, Guid.NewGuid(), [new("teacher", site)], [room.Id]);
        var at = DateTimeOffset.UtcNow.AddHours(-2);
        var lesson = new Lesson(Guid.NewGuid(), site, room.Id, teacher.Id, "Dars", "active",
            at, at.AddMinutes(45), null, null, []);
        var fake = new LessonHub(me, room);
        using var http = new HttpClient(fake) { BaseAddress = new Uri("https://hub.test") };
        var hub = new ClassroomClient(http);
        var start = new LessonChange(me.OrganizationId, teacher.Id, site, room.Id, null, "\uFEFFDars\uFEFF", 45);
        Task<Lesson> Start() => start.ApplyAsync(hub, () => true, default);
        var end = new LessonChange(me.OrganizationId, teacher.Id, site, room.Id, lesson.Id, null, 0);
        Task<Lesson> End() => end.ApplyAsync(hub, () => true, default);

        // Bo‘sh xonada birinchi POST javobi yo‘qoladi. GET xonaning hozirgi holatini beradi.
        fake.Reply = () => throw new HttpRequestException("Aloqa uzildi.");
        await Expect<HttpRequestException>(Start);
        Check(start.OutcomeUnknown && await hub.GetActiveLessonAsync(room.Id) == null);
        fake.Reply = () => Json(lesson, HttpStatusCode.Created);
        Check((await Start()).Id == lesson.Id && !start.OutcomeUnknown);
        Check(fake.Posts.Count == 2 && fake.Posts[0] == fake.Posts[1] && fake.Posts[0].Key == start.RequestId);
        using (var body = JsonDocument.Parse(fake.Posts[0].Body))
            Check(body.RootElement.EnumerateObject().Count() == 2 && body.RootElement.GetProperty("title").GetString() == "Dars" &&
                body.RootElement.GetProperty("durationMinutes").GetInt32() == 45);

        // Yakunlash oddiy va manzilli. Mahalliy soat bo‘yicha muddati o‘tgan, lekin hubda hali faol dars.
        fake.Active = lesson;
        fake.Reply = () => Error(HttpStatusCode.RequestTimeout);
        await Expect<HubRequestException>(End);
        Check(end.OutcomeUnknown);
        fake.Reply = () => Json(lesson with { Status = "ended", EndReason = "teacher", EndedAt = at.AddHours(1) });
        Check((await End()).Id == lesson.Id && !end.OutcomeUnknown);
        Check(fake.Posts.Count == 4 && fake.Posts[2] == fake.Posts[3] && fake.Posts[2].Key == end.RequestId &&
            fake.Posts[2].Body == "{}" && end.RequestId != start.RequestId);

        // Javob yo‘qolgach o‘sha xonada boshqa dars yoki boshqa egasi paydo bo‘lsa, POST takrorlanmaydi.
        fake.Reply = () => Error(HttpStatusCode.ServiceUnavailable);
        await Expect<HubRequestException>(End);
        int writes = fake.Posts.Count;
        foreach (var other in new Lesson?[] { null, lesson with { Id = Guid.NewGuid() },
            lesson with { TeacherUserId = Guid.NewGuid() }, lesson with { SiteId = Guid.NewGuid() } })
        {
            fake.Active = other;
            await Expect<InvalidDataException>(End);
            Check(fake.Posts.Count == writes && end.OutcomeUnknown);
        }
        fake.Active = lesson;
        await Expect<InvalidDataException>(Start);
        fake.Active = null;
        fake.Rooms = [];
        await Expect<InvalidDataException>(Start);
        fake.Rooms = [room];
        foreach (var changed in new[] { me with { OrganizationId = Guid.NewGuid() }, me with { RoomIds = [] },
            me with { User = teacher with { Id = Guid.NewGuid() } }, me with { User = teacher with { MustChangePassword = true } },
            me with { Assignments = [new("teacher", Guid.NewGuid()), new("it_support", site)] } })
        {
            fake.Account = changed;
            await Expect<InvalidDataException>(Start);
        }
        fake.Account = me;
        await Expect<InvalidDataException>(() => start.ApplyAsync(hub, () => false, default));
        using var cancel = new CancellationTokenSource();
        cancel.Cancel();
        await Expect<OperationCanceledException>(() => start.ApplyAsync(hub, () => true, cancel.Token));
        Check(fake.Posts.Count == writes);

        fake.Reply = () => Json(lesson with { SiteId = Guid.NewGuid() }, HttpStatusCode.Created);
        await Expect<InvalidDataException>(Start);
        Check(start.OutcomeUnknown);
        fake.Reply = () => Error(HttpStatusCode.Conflict);
        await Expect<HubRequestException>(Start);
        Check(!start.OutcomeUnknown);
        var lostReply = new LessonChange(me.OrganizationId, teacher.Id, site, room.Id, null, "Dars", 45);
        Task<Lesson> LostStart() => lostReply.ApplyAsync(hub, () => true, default);
        fake.Reply = () =>
        {
            fake.Active = lesson;
            throw new HttpRequestException("Hub javobi kelmadi.");
        };
        await Expect<HttpRequestException>(LostStart);
        writes = fake.Posts.Count;
        Check((await hub.GetActiveLessonAsync(room.Id))?.Id == lesson.Id && lostReply.OutcomeUnknown);
        await Expect<InvalidDataException>(LostStart);
        Check(fake.Posts.Count == writes);

        Console.WriteLine("Bo‘sh xona, darsni ochish/yakunlash, hubdagi faol dars, ayni kalit, tanlov va ruxsat almashishi tekshirildi.");
    }

    private static void Check(bool ok)
    {
        if (!ok) throw new Exception("Dars so‘rovi yoki urinish holati kutilganiga mos kelmadi.");
    }

    private static async Task Expect<T>(Func<Task<Lesson>> action) where T : Exception
    {
        try { await action(); }
        catch (T) { return; }
        throw new Exception($"Kutilgan xato qaytmadi: {typeof(T).Name}");
    }

    private static HttpResponseMessage Json<T>(T value, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = JsonContent.Create(value) };

    private static HttpResponseMessage Error(HttpStatusCode status) =>
        Json(new { error = new { code = "test_error", message = "Sinov" } }, status);

    private sealed class LessonHub(SessionProfile me, Room room) : HttpMessageHandler
    {
        internal SessionProfile Account = me;
        internal Room[] Rooms = [room];
        internal Lesson? Active;
        internal Func<HttpResponseMessage> Reply = () => throw new Exception("Kutilmagan POST.");
        internal List<(Guid Key, string Path, string Body)> Posts { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == HttpMethod.Get)
            {
                if (path == "/api/v1/me") return Json(Account);
                if (path == $"/api/v1/sites/{room.SiteId:D}/rooms") return Json(new { rooms = Rooms });
                if (path == $"/api/v1/rooms/{room.Id:D}/lessons/active") return Json(new { lesson = Active });
            }
            if (request.Method != HttpMethod.Post || (path != $"/api/v1/rooms/{room.Id:D}/lessons" &&
                (Active == null || path != $"/api/v1/lessons/{Active.Id:D}/end"))) throw new Exception($"Kutilmagan so‘rov: {path}");
            var key = Guid.Parse(request.Headers.GetValues("Idempotency-Key").Single());
            Posts.Add((key, path, await request.Content!.ReadAsStringAsync(token)));
            return Reply();
        }
    }
}
