using System.Windows;

namespace NetSchool.Teacher;

public partial class MainWindow
{
    private readonly RoomRoster roster = new();
    private bool rosterSessionExpired;

    private void ResetRoster()
    {
        roster.Cancel();
        RosterPanel.Visibility = Visibility.Collapsed;
        RosterList.ItemsSource = null;
        RosterStatus.Text = "";
    }

    private void ShowRoster(RosterRow[] rows, string status)
    {
        RosterList.ItemsSource = rows;
        RosterStatus.Text = status;
        RosterPanel.Visibility = Visibility.Visible;
    }

    private void RosterSessionExpired()
    {
        // 401 butun sessiyaga tegishli. Joriy amal tugaguncha ikkinchi chiqishni boshlamaymiz.
        rosterSessionExpired = true;
        StopPreview("Sessiya tugadi.");
        if (!busy) _ = RunAsync(() => Task.CompletedTask);
    }
}
