using System.Windows;
using System.Windows.Controls;
using NetSchool.Client;

namespace NetSchool.Teacher;

public partial class MainWindow
{
    private CancellationTokenSource? checkingHelp;

    private void ResetHelp()
    {
        HelpPanel.Visibility = Visibility.Collapsed;
        HelpList.ItemsSource = null;
        HelpStatus.Text = "";
    }

    private void ShowHelp(ClassroomHelpRequest[] requests)
    {
        HelpList.ItemsSource = requests.OrderBy(request => request.RaisedAt).ThenBy(request => request.Id).ToArray();
        HelpList.SelectedIndex = -1;
        HelpList.Visibility = requests.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        HelpStatus.Text = requests.Length == 0 ? "Ochiq yordam so‘rovlari yo‘q." : $"Ochiq so‘rovlar: {requests.Length}.";
        HelpPanel.Visibility = Visibility.Visible;
    }

    private void UpdateHelpButton() => ClearHelp.IsEnabled = !busy && CanSend && HelpList.SelectedItem is ClassroomHelpRequest;

    private void Help_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (IsInitialized) UpdateHelpButton();
    }

    private async void ClearHelp_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        if (!CanSend || session is not { } hub || profile is not { } account || lesson is not { } active ||
            Rooms.SelectedItem is not AssignedRoom room || HelpList.SelectedItem is not ClassroomHelpRequest request) return;
        var target = new HelpRequestSelection(account.OrganizationId, account.User.Id, room, active.SiteId, active.Id, request);
        bool StillSelected() => session == hub && CanSend && profile?.User.Id == target.TeacherId &&
            profile.OrganizationId == target.OrganizationId && ReferenceEquals(Rooms.SelectedItem, room) &&
            lesson?.Id == target.LessonId && lesson.SiteId == target.SiteId && ReferenceEquals(HelpList.SelectedItem, request);

        using var cancellation = new CancellationTokenSource();
        checkingHelp = cancellation;
        try
        {
            var (fresh, snapshot) = await target.ClearAsync(hub.Classroom, StillSelected, cancellation.Token);
            if (!StillSelected()) return;
            ShowRoom(room, fresh, snapshot);
            Notice.Text = $"So‘rov ochiq ro‘yxatdan chiqdi ({request.Id:D}).";
        }
        catch
        {
            if (session == hub && ReferenceEquals(Rooms.SelectedItem, room))
            {
                lessonVerified = false;
                ResetHelp();
                StopPreview("Dars holati tasdiqlanmadi.");
                LessonDetails.Text = "Yordam so‘rovi holati tasdiqlanmadi. Darsni yangilang.";
            }
            throw;
        }
        finally { checkingHelp = null; }
    });
}
