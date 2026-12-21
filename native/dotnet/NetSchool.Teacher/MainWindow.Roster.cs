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
        rosterRows = [];
        RosterList.ItemsSource = null;
        RosterStatus.Text = "";
    }

    private void RosterSessionExpired()
    {
        // 401 butun sessiyaga tegishli. Joriy amal tugaguncha ikkinchi chiqishni boshlamaymiz.
        rosterSessionExpired = true;
        StopPreview("Sessiya tugadi.");
        if (!busy) _ = RunAsync(() => Task.CompletedTask);
    }
}
