using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed class PreviewLease(Guid organizationId, Guid teacherId, Guid siteId, Guid roomId, Guid lessonId) : IDisposable
{
    internal static readonly TimeSpan CheckInterval = TimeSpan.FromSeconds(5);
    internal static readonly TimeSpan MaxSilence = TimeSpan.FromSeconds(10);
    private readonly CancellationTokenSource lifetime = new(MaxSilence);
    private readonly SemaphoreSlim checking = new(1);
    public CancellationToken Token => lifetime.Token;
    public Lesson? CurrentLesson { get; private set; }
    private HashSet<Guid>? approvedRecipients;

    public bool ApproveRecipients(Lesson shown)
    {
        var recipients = shown.DeviceIds.ToHashSet();
        if (Token.IsCancellationRequested || approvedRecipients != null || CurrentLesson is not { } current ||
            shown.Id != lessonId || shown.SiteId != siteId || shown.RoomId != roomId || recipients.Count == 0 ||
            recipients.Count != shown.DeviceIds.Length || recipients.Count != current.DeviceIds.Length ||
            !recipients.SetEquals(current.DeviceIds))
            return false;
        approvedRecipients = recipients;
        return true;
    }

    public bool AcceptsRecipients(Lesson active) =>
        approvedRecipients == null ||
        (approvedRecipients.Count == active.DeviceIds.Length && approvedRecipients.SetEquals(active.DeviceIds));

    public async Task VerifyAsync(ClassroomClient hub)
    {
        // Picker javobi va davriy tekshiruv bir paytda eskirgan javobni qo‘llamasin.
        await checking.WaitAsync(Token);
        try
        {
            var account = await hub.GetSessionAsync(Token);
            var current = await hub.GetActiveLessonAsync(roomId, Token);
            if (!Confirm(account, current, DateTimeOffset.UtcNow)) throw new OperationCanceledException(Token);
        }
        catch
        {
            Stop();
            throw;
        }
        finally
        {
            checking.Release();
        }
    }


    public bool Confirm(SessionProfile profile, Lesson? active, DateTimeOffset now)
    {
        if (Token.IsCancellationRequested) return false;
        if (active == null || !AcceptsRecipients(active) || active.Id != lessonId || active.SiteId != siteId || active.RoomId != roomId ||
            active.TeacherUserId != teacherId || active.Status != "active" || active.EndedAt != null ||
            active.ScheduledEndAt <= now || profile.OrganizationId != organizationId ||
            profile.User.Id != teacherId || profile.User.MustChangePassword || !profile.RoomIds.Contains(roomId) ||
            !profile.Assignments.Any(a => a.Role == "teacher" && a.SiteId == active.SiteId))
        {
            Stop();
            return false;
        }
        CurrentLesson = active;
        var remaining = active.ScheduledEndAt - now;
        lifetime.CancelAfter(remaining < MaxSilence ? remaining : MaxSilence);
        return !Token.IsCancellationRequested;
    }

    public void Stop() => lifetime.Cancel();

    public void Dispose()
    {
        Stop();
        lifetime.Dispose();
        checking.Dispose();
    }
}

internal static class PreviewFrameLimits
{
    // BGRA kadr ko‘pi bilan 34 MiB; o‘lchamlar ko‘paytmasi int chegarasidan oshishi mumkin.
    public static bool Fits(int width, int height) =>
        width is > 0 and <= 8192 && height is > 0 and <= 8192 && (long)width * height <= 4096L * 2160;
}
