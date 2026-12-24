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
        // Ro‘yxat dasturdan bo‘shatildi: o‘qituvchining tanlovi saqlanadi, yangi ro‘yxatda tiklanadi.
        renderingRoster = true;
        try { RosterList.ItemsSource = null; }
        finally { renderingRoster = false; }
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
