using System.Diagnostics;
using System.IO;
using System.Net;
using NetSchool.Client;

namespace NetSchool.Teacher;

// Bir urinishning manzili, mazmuni va idempotent kaliti birga saqlanadi.
internal sealed record LessonChange(Guid OrganizationId, Guid TeacherId, Guid SiteId, Guid RoomId,
    Guid? LessonId, string? Title, int DurationMinutes)
{
    internal Guid RequestId { get; } = Guid.NewGuid();
    private readonly long created = Stopwatch.GetTimestamp();
    internal bool OutcomeUnknown { get; private set; }
    internal bool Expired => Stopwatch.GetElapsedTime(created) >= TimeSpan.FromHours(24);

    internal static async Task<SessionProfile> ReadAccountAsync(ClassroomClient hub, Guid organizationId, Guid teacherId,
        Guid roomId, Guid? siteId, CancellationToken token)
    {
        var account = await hub.GetSessionAsync(token);
        if (account.OrganizationId != organizationId || account.User.Id != teacherId)
            throw new InvalidDataException("Hisob o‘zgardi. Qayta kiring.");
        if (account.User.MustChangePassword || !account.RoomIds.Contains(roomId) ||
            !account.Assignments.Any(a => a.Role == "teacher" && a.SiteId.HasValue && (siteId == null || a.SiteId == siteId)))
            throw new InvalidDataException("Bu xona uchun o‘qituvchi ruxsati tasdiqlanmadi.");
        return account;
    }

    internal async Task<Lesson> ApplyAsync(ClassroomClient hub, Func<bool> stillSelected, CancellationToken token)
    {
        await ReadAccountAsync(hub, OrganizationId, TeacherId, RoomId, SiteId, token);
        if (LessonId == null && !(await hub.GetRoomsAsync(SiteId, token)).Any(r => r.Id == RoomId))
            throw new InvalidDataException("Xona tanlangan filial katalogida topilmadi.");

        var active = await hub.GetActiveLessonAsync(RoomId, token);
        if (active?.Id != LessonId || (active != null &&
            (active.SiteId != SiteId || active.TeacherUserId != TeacherId)))
            throw new InvalidDataException("Faol dars o‘zgardi. Xonadagi joriy holatni tekshiring.");
        token.ThrowIfCancellationRequested();
        if (!stillSelected() || Expired)
            throw new InvalidDataException("Tanlov o‘zgardi yoki so‘rov muddati tugadi. Darsni yangilang.");

        OutcomeUnknown = true;
        try
        {
            var result = LessonId is Guid ending
                ? await hub.EndLessonAsync(ending, RequestId, token)
                : await hub.StartLessonAsync(RoomId, Title, DurationMinutes, RequestId, token);
            if (result.RoomId != RoomId || result.SiteId != SiteId || result.TeacherUserId != TeacherId ||
                (LessonId != null && (result.Id != LessonId || result.EndReason != "teacher")))
                throw new InvalidDataException("Hub javobi tasdiqlangan dars so‘roviga mos kelmadi.");
            OutcomeUnknown = false;
            return result;
        }
        catch (HubRequestException ex) when ((int?)ex.StatusCode is >= 400 and < 500 &&
            ex.StatusCode != HttpStatusCode.RequestTimeout)
        {
            OutcomeUnknown = false;
            throw;
        }
    }
}
