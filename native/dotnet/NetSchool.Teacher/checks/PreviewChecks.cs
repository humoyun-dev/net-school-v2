using NetSchool.Client;
using NetSchool.Teacher;

internal static class PreviewChecks
{
    public static async Task RunAsync()
    {
        var now = DateTimeOffset.UtcNow;
        var org = Guid.NewGuid();
        var site = Guid.NewGuid();
        var room = Guid.NewGuid();
        var teacher = new SessionUser(Guid.NewGuid(), "teacher", "Sinov", false);
        var me = new SessionProfile(teacher, org, [new("teacher", site)], [room]);
        var lesson = new Lesson(Guid.NewGuid(), site, room, teacher.Id, null, "active", now, now.AddHours(1),
            null, null, []);
        PreviewLease NewRun() => new(org, teacher.Id, site, room, lesson.Id);

        await BroadcastChecks.RunAsync();
        using (var run = NewRun())
        {
            var one = Guid.NewGuid();
            var two = Guid.NewGuid();
            var offered = lesson with { DeviceIds = [one, two] };
            var changed = lesson with { DeviceIds = [one, Guid.NewGuid()] };
            if (!run.Confirm(me, lesson, now) || run.ApproveRecipients(lesson) ||
                !run.Confirm(me, changed, now) || run.ApproveRecipients(offered) ||
                !run.Confirm(me, offered, now) || run.ApproveRecipients(offered with { SiteId = Guid.NewGuid() }) ||
                !run.ApproveRecipients(offered) ||
                !run.Confirm(me, lesson with { DeviceIds = [two, one] }, now) ||
                run.Confirm(me, changed, now) || !run.Token.IsCancellationRequested)
                throw new Exception("Ulashish faqat tasdiqlangan dars qurilmalariga ruxsat etiladi.");
        }

        var otherSite = Guid.NewGuid();
        (SessionProfile Account, Lesson? Lesson)[] revoked =
        [
            (me, null),
            (me, lesson with { Status = "ended", EndedAt = now }),
            (me, lesson with { ScheduledEndAt = now }),
            (me, lesson with { Id = Guid.NewGuid() }),
            (me, lesson with { RoomId = Guid.NewGuid() }),
            (me with { Assignments = [new("teacher", site), new("teacher", otherSite)] }, lesson with { SiteId = otherSite }),
            (me, lesson with { TeacherUserId = Guid.NewGuid() }),
            (me with { OrganizationId = Guid.NewGuid() }, lesson),
            (me with { RoomIds = [] }, lesson),
            (me with { Assignments = [new("teacher", Guid.NewGuid())] }, lesson),
            (me with { User = teacher with { Id = Guid.NewGuid() } }, lesson),
            (me with { User = teacher with { MustChangePassword = true } }, lesson)
        ];
        foreach (var state in revoked)
        {
            using var run = NewRun();
            int stops = 0;
            using var stopped = run.Token.Register(() => stops++);
            if (!run.Confirm(me, lesson, now) || run.Confirm(state.Account, state.Lesson, now) ||
                run.Confirm(me, lesson, now) || stops != 1)
                throw new Exception("Dars ruxsati o‘zgarganda ko‘rik butunlay to‘xtashi kerak.");
        }

        using (var run = NewRun())
        {
            run.Stop();
            if (run.Confirm(me, lesson, now)) throw new Exception("Kech kelgan picker javobi qabul qilindi.");
        }
        using (var run = NewRun())
        {
            var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var signal = run.Token.Register(() => stopped.TrySetResult());
            if (!run.Confirm(me, lesson with { ScheduledEndAt = now.AddMilliseconds(50) }, now))
                throw new Exception("Faol dars rad etildi.");
            await stopped.Task.WaitAsync(TimeSpan.FromSeconds(2));
            if (run.Confirm(me, lesson, now)) throw new Exception("Muddati tugagan ko‘rik tiklandi.");
        }
        using (var run = NewRun())
        using (var offline = new HttpClient(new OfflineHub()) { BaseAddress = new Uri("https://hub.test") })
        {
            try { await run.VerifyAsync(new ClassroomClient(offline)); }
            catch (HttpRequestException) when (run.Token.IsCancellationRequested) { }
            if (!run.Token.IsCancellationRequested) throw new Exception("Ulanish uzilganda ko‘rik davom etdi.");
        }
        if (!BroadcastProfile.Choices.Select(p => (p.Width, p.Height, p.Fps))
                .SequenceEqual([(1280, 720, 15), (1920, 1080, 30)]))
            throw new Exception("Namoyish profillari yoki boshlang‘ich sifat o‘zgargan.");
        if (PreviewLease.CheckInterval >= PreviewLease.MaxSilence || PreviewLease.MaxSilence > TimeSpan.FromSeconds(10) ||
            !PreviewFrameLimits.Fits(3840, 2160) || !PreviewFrameLimits.Fits(2160, 4096) ||
            PreviewFrameLimits.Fits(0, 1080) || PreviewFrameLimits.Fits(4097, 2160) ||
            PreviewFrameLimits.Fits(int.MaxValue, int.MaxValue))
            throw new Exception("Ko‘rikning vaqt yoki kadr o‘lchami chegarasi buzildi.");
        Console.WriteLine("Dars, sessiya, bekor qilish, uzilish, muddat va kadr chegaralari tekshirildi.");
    }

    private sealed class OfflineHub : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation) =>
            Task.FromException<HttpResponseMessage>(new HttpRequestException("Hub bilan aloqa uzildi."));
    }
}
