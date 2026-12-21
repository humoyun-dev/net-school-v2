using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.ExceptionServices;
using System.Text.Json;
using System.Windows;
using NetSchool.Client;

namespace NetSchool.Teacher;

public partial class MainWindow
{
    private LessonChange? pendingChange;
    private CancellationTokenSource? changingLesson;

    private bool CanStartLesson => lessonVerified && lesson == null && profile is { User.MustChangePassword: false } &&
        Rooms.SelectedItem is AssignedRoom { SiteId: Guid site } room && profile.RoomIds.Contains(room.Id) &&
        profile.Assignments.Any(a => a.Role == "teacher" && a.SiteId == site);

    private void UpdateLessonControls()
    {
        StartLessonPanel.Visibility = CanStartLesson ? Visibility.Visible : Visibility.Collapsed;
        EndLesson.Visibility = CanSend ? Visibility.Visible : Visibility.Collapsed;
        LessonTitle.IsReadOnly = LessonDuration.IsReadOnly = pendingChange != null;
        StartLesson.Content = pendingChange is { LessonId: null } ? "Ayni boshlash so‘rovini takrorlash" : "Darsni boshlash";
        EndLesson.Content = pendingChange?.LessonId != null ? "Ayni yakunlash so‘rovini takrorlash" : "Darsni yakunlash";
    }

    private async void StartLesson_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        if (!CanStartLesson || Rooms.SelectedItem is not AssignedRoom { SiteId: Guid site } room) return;
        var title = LessonTitle.Text;
        if (title.Length > 100 || !int.TryParse(LessonDuration.Text.Trim(), NumberStyles.None,
                CultureInfo.InvariantCulture, out var minutes) || minutes is < 5 or > 480)
            throw new ArgumentException("Dars nomi 100 belgigacha, davomiyligi 5 dan 480 daqiqagacha bo‘lishi kerak.");
        var change = pendingChange ?? new(profile!.OrganizationId, profile.User.Id, site, room.Id,
            null, title, minutes);
        await ApplyLessonChangeAsync(change, room);
    });

    private async void EndLesson_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        if (!CanSend || Rooms.SelectedItem is not AssignedRoom room || lesson is not { } target) return;
        if (MessageBox.Show(this,
            $"{room.Label}\nFilial ID: {target.SiteId:D}\nXona ID: {room.Id:D}\n" +
            $"Dars: {target.Title ?? "Faol dars"} ({target.Id:D})\n\nDarsni yakunlaysizmi?",
            "Darsni yakunlash", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
        StopPreview("Darsni yakunlash tasdiqlandi.");
        var change = pendingChange ?? new(profile!.OrganizationId, profile.User.Id, target.SiteId, room.Id, target.Id, null, 0);
        await ApplyLessonChangeAsync(change, room);
    });

    private async Task ApplyLessonChangeAsync(LessonChange change, AssignedRoom room)
    {
        var hub = session!;
        bool StillSelected() => session == hub && ReferenceEquals(Rooms.SelectedItem, room) &&
            profile?.User.Id == change.TeacherId && profile.OrganizationId == change.OrganizationId &&
            room.Id == change.RoomId && (room.SiteId ?? lesson?.SiteId) == change.SiteId && lesson?.Id == change.LessonId;
        if (!StillSelected()) throw new InvalidDataException("Tanlangan xona yoki dars o‘zgardi.");
        using var request = new CancellationTokenSource();
        changingLesson = request;
        lessonVerified = false;
        ResetHelp();
        LessonActionStatus.Text = "";
        Lesson? reply = null;
        string status;
        Exception? failure = null;
        try
        {
            try
            {
                reply = await change.ApplyAsync(hub.Classroom, StillSelected, request.Token);
                if (!StillSelected()) return;
                pendingChange = null;
                status = change.LessonId == null ? $"Hub dars boshlanganini tasdiqladi ({reply.Id:D})." :
                    $"Hub dars yakunlanganini tasdiqladi ({reply.Id:D}).";
            }
            catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized) { throw; }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or JsonException or IOException or InvalidDataException)
            {
                failure = ex;
                if (!StillSelected()) return;
                pendingChange = change.OutcomeUnknown && !change.Expired ? change : null;
                status = pendingChange != null
                    ? "Oldingi so‘rov natijasi noma’lum. Qayta urinishdan oldin xonaning joriy holatini tekshiring."
                    : "Dars so‘rovi tasdiqlanmadi.";
            }

            // Replay javobi tarixiy bo‘lishi mumkin. Faol darsni faqat yangi GET belgilaydi.
            if (failure != null) LessonActionStatus.Text = status;
            if (StillSelected() && !request.IsCancellationRequested)
            {
                await LoadLessonAsync(request.Token);
                if (session == hub && ReferenceEquals(Rooms.SelectedItem, room) && lessonVerified)
                {
                    bool matches = reply == null || (change.LessonId == null
                        ? lesson?.Id == reply.Id && lesson.TeacherUserId == change.TeacherId && lesson.SiteId == change.SiteId
                        : lesson?.Id != reply.Id);
                    LessonActionStatus.Text = matches ? status : "So‘rov javobi xonaning joriy holatidan farq qiladi.";
                }
            }
            if (failure != null) ExceptionDispatchInfo.Throw(failure);
        }
        finally { changingLesson = null; }
    }
}
