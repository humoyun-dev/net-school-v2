using System.IO;
using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed record HelpRequestSelection(Guid OrganizationId, Guid TeacherId, AssignedRoom Room, Guid SiteId,
    Guid LessonId, ClassroomHelpRequest Request)
{
    // Bitta to‘liq snapshot darsni, qatnashchilarni va ochiq so‘rovlarni birga yangilaydi.
    internal static async Task<(SessionProfile Account, RoomSnapshot Snapshot)> ReadRoomAsync(
        ClassroomClient hub, Guid organizationId, Guid teacherId, AssignedRoom room, CancellationToken token)
    {
        var account = await LessonChange.ReadAccountAsync(hub, organizationId, teacherId, room.Id, room.SiteId, token);
        var page = await hub.GetRoomEventsAsync(room.Id, after: null, cancellation: token);
        if (!page.Resync || page.Snapshot is not { } snapshot)
            throw new InvalidDataException("Xonaning to‘liq holati qaytmadi. Darsni yangilang.");
        if (snapshot.Lesson is { } lesson && !room.Matches(account, lesson))
            throw new InvalidDataException("Dars tanlangan xona yoki o‘qituvchining filialiga mos kelmadi.");
        return (account, snapshot);
    }

    internal async Task<(SessionProfile Account, RoomSnapshot Snapshot)> ClearAsync(ClassroomClient hub,
        Func<bool> stillSelected, CancellationToken token)
    {
        void CheckSelection()
        {
            token.ThrowIfCancellationRequested();
            if (!stillSelected()) throw new InvalidDataException("Yordam so‘rovi tanlovi o‘zgardi. Darsni yangilang.");
        }

        void CheckLesson(RoomSnapshot snapshot)
        {
            if (snapshot.Lesson is not { } lesson || lesson.Id != LessonId || lesson.SiteId != SiteId ||
                lesson.TeacherUserId != TeacherId || Request.LessonId != LessonId || !lesson.DeviceIds.Contains(Request.DeviceId))
                throw new InvalidDataException("Dars yoki qurilma o‘zgardi. Darsni yangilang.");
        }

        CheckSelection();
        var before = await ReadRoomAsync(hub, OrganizationId, TeacherId, Room, token);
        CheckLesson(before.Snapshot);
        if (!before.Snapshot.HelpRequests.Contains(Request))
            throw new InvalidDataException("Tanlangan so‘rov endi ochiq ro‘yxatda yo‘q yoki o‘zgargan. Darsni yangilang.");
        CheckSelection();
        await hub.ClearHelpRequestAsync(Request.Id, token);
        CheckSelection();
        var after = await ReadRoomAsync(hub, OrganizationId, TeacherId, Room, token);
        CheckSelection();
        CheckLesson(after.Snapshot);
        if (after.Snapshot.HelpRequests.Any(open => open.Id == Request.Id))
            throw new InvalidDataException("Tanlangan yordam so‘rovi hali ochiq. Darsni yangilang.");
        return after;
    }
}
