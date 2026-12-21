using System.Diagnostics;
using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using NetSchool.Client;
using NetSchool.Device;

namespace NetSchool.Teacher;

// D03: bloklash/ochish, har qurilma natijasi, jonli yangilanish, panelni brauzerda ochish, ulashish belgisi.
public partial class MainWindow
{
    private static readonly string Lang = CommandResults.Language();
    private RoomLiveState? live;
    private CancellationTokenSource? following;
    private TeacherSession? followedHub;
    private AssignedRoom? followedRoom;
    private RosterRow[] rosterRows = [];
    private readonly HashSet<Guid> selectedDevices = [];
    private bool renderingRoster;
    private bool liveSeen;
    private Guid? liveLessonId;
    private bool reloadPending;
    private readonly OverlayKeys overlayKeys = new();
    private DeviceRow[] shownRows = [];

    // Kuzatuv xona + sessiya bo‘yicha bitta. Dars almashsa ham davom etadi (hodisalar xonaga tegishli).
    private void EnsureFollowing()
    {
        if (session is not { } hub || Rooms.SelectedItem is not AssignedRoom room)
        {
            StopFollowing();
            return;
        }
        if (following != null && followedHub == hub && ReferenceEquals(followedRoom, room)) return;
        StopFollowing();
        var cancellation = new CancellationTokenSource();
        var state = new RoomLiveState();
        (following, followedHub, followedRoom, live) = (cancellation, hub, room, state);
        _ = FollowAsync(hub, room, state, cancellation);
    }

    // Kuzatuv kutilmaganda tugasa, jim o‘lmaydi: xabar chiqadi va «Darsni yangilash» uni qayta ishga tushiradi.
    private async Task FollowAsync(TeacherSession hub, AssignedRoom room, RoomLiveState state, CancellationTokenSource cancellation)
    {
        bool expired = false;
        try
        {
            await LiveFollower.RunAsync(hub.Events, room.Id, state, () => { if (live == state) LiveChanged(); },
                () => { expired = true; if (live == state) RosterSessionExpired(); }, LiveFollower.NewBackoff(), Task.Delay, cancellation.Token);
        }
        catch (Exception ex) when (!cancellation.IsCancellationRequested)
        {
            Trace.TraceError($"LiveFollower to‘xtadi: {ex.GetType().Name}");
        }
        if (cancellation.IsCancellationRequested || expired || live != state) return;
        following = null;
        Notice.Text = "Jonli yangilanish to‘xtadi. «Darsni yangilash» tugmasi uni qayta ishga tushiradi.";
    }

    private void StopFollowing()
    {
        following?.Cancel();
        (following, followedHub, followedRoom, live) = (null, null, null, null);
        liveSeen = false;
        liveLessonId = null;
        selectedDevices.Clear();
        rosterRows = [];
        shownRows = [];
        overlayKeys.Clear();
        CommandSummary.Text = "";
    }

    private void LiveChanged()
    {
        if (live is not { } state || session == null) return;
        var active = state.Lesson is { Status: "active" } current ? current : null;
        // Dars boshlandi, tugadi yoki almashdi: tasdiqlangan yo‘l bilan to‘liq qayta yuklanadi.
        if (!liveSeen || active?.Id != liveLessonId)
        {
            liveSeen = true;
            liveLessonId = active?.Id;
            if (active?.Id != lesson?.Id)
            {
                if (busy) reloadPending = true;
                else _ = ReloadFromLiveAsync();
                return;
            }
        }
        if (lessonVerified && lesson != null && active?.Id == lesson.Id) RefreshHelp(state);
        RenderRoster();
        RenderResults();
    }

    // Avtomatik qayta yuklash tasdiqlanmasa, buyruq tugmalari o‘chiq qoladi (CanSend) va sabab ko‘rsatiladi.
    internal async Task ReloadFromLiveAsync()
    {
        await RunAsync(LoadLessonAsync);
        if (session != null && !lessonVerified && !busy)
            Notice.Text = "Dars holati avtomatik tasdiqlanmadi. Buyruqlar o‘chirildi. «Darsni yangilash» tugmasini bosing.";
    }

    // Ro‘yxat o‘zgarmasa, o‘qituvchi tanlagan qator saqlanadi.
    private void RefreshHelp(RoomLiveState state)
    {
        var open = state.HelpRequests.OrderBy(r => r.RaisedAt).ThenBy(r => r.Id).ToArray();
        var shown = HelpList.Items.OfType<ClassroomHelpRequest>().Select(r => r.Id);
        if (HelpPanel.Visibility == Visibility.Visible && shown.SequenceEqual(open.Select(r => r.Id))) return;
        var selected = (HelpList.SelectedItem as ClassroomHelpRequest)?.Id;
        ShowHelp(open);
        if (selected != null) HelpList.SelectedItem = open.FirstOrDefault(r => r.Id == selected);
    }

    private void ShowRoster(RosterRow[] rows, string status)
    {
        rosterRows = rows;
        RosterStatus.Text = status;
        RosterPanel.Visibility = Visibility.Visible;
        RenderRoster();
    }

    private IEnumerable<ClassroomCommand> LessonCommands() =>
        lesson is { } active && live != null ? live.Commands.Where(c => c.LessonId == active.Id) : [];

    private void RenderRoster()
    {
        // Ro‘yxatdan chiqqan kompyuter tanlovda qolmasin (ro‘yxat yuklanayotganda bo‘sh bo‘lishi mumkin).
        if (rosterRows.Length > 0) selectedDevices.IntersectWith(rosterRows.Select(r => r.DeviceId));
        var rows = CommandResults.Rows(rosterRows, LessonCommands(), Lang);
        if (!rows.SequenceEqual(shownRows))
        {
            // Qator o‘zgarmasa ListBox ga tegmaymiz; o‘zgarsa aylantirish joyi va tanlov tiklanadi.
            var scroll = FindScrollViewer(RosterList);
            var offset = scroll?.VerticalOffset ?? 0;
            renderingRoster = true;
            try
            {
                RosterList.ItemsSource = shownRows = rows;
                foreach (var row in rows.Where(r => selectedDevices.Contains(r.DeviceId))) RosterList.SelectedItems.Add(row);
                RosterList.UpdateLayout();
                scroll?.ScrollToVerticalOffset(offset);
            }
            finally { renderingRoster = false; }
        }
        UpdateControls();
    }

    private static ScrollViewer? FindScrollViewer(DependencyObject parent)
    {
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(parent); i++)
        {
            var child = VisualTreeHelper.GetChild(parent, i);
            if (child is ScrollViewer found || (found = FindScrollViewer(child)!) != null) return found;
        }
        return null;
    }

    private void RenderResults()
    {
        var recent = LessonCommands().OrderByDescending(c => long.TryParse(c.Sequence, out var n) ? n : 0).Take(5);
        CommandSummary.Text = string.Join("\n", recent.Select(c => CommandResults.SummaryText(c, Lang)));
    }

    private void Roster_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (renderingRoster) return;
        selectedDevices.Clear();
        foreach (var row in RosterList.SelectedItems.OfType<DeviceRow>()) selectedDevices.Add(row.DeviceId);
        UpdateControls();
    }

    private void UpdateOverlayControls()
    {
        var ready = CanSend && lesson is { DeviceIds.Length: > 0 };
        OverlayPanel.Visibility = ready ? Visibility.Visible : Visibility.Collapsed;
        LockRoom.IsEnabled = UnlockRoom.IsEnabled = ready;
        OverlayScope.Text = selectedDevices.Count > 0 ? $"Nishon: tanlangan {selectedDevices.Count} ta kompyuter." :
            $"Nishon: darsdagi barcha {lesson?.DeviceIds.Length ?? 0} ta kompyuter.";
    }

    private async void LockRoom_Click(object sender, RoutedEventArgs e) => await RunAsync(() => IssueOverlayAsync(true));

    private async void UnlockRoom_Click(object sender, RoutedEventArgs e) => await RunAsync(() => IssueOverlayAsync(false));

    // Har bosish yangi Idempotency-Key bilan boradi: bu alohida niyat.
    private async Task IssueOverlayAsync(bool locking)
    {
        if (!CanSend || lesson is not { } target || session is not { } hub) return;
        var targets = CommandResults.Targets(selectedDevices, target);
        var type = locking ? "overlay.lock" : "overlay.unlock";
        // Yangi niyat yangi kalit oladi; noaniq xatodan keyingi takror bosish ayni kalitni ishlatadi.
        var key = overlayKeys.KeyFor(target.Id, type, locking ? LockMessage.Text : null, targets);
        ClassroomCommand command;
        try
        {
            command = locking
                ? await hub.Classroom.LockAsync(target.Id, LockMessage.Text, targets, key)
                : await hub.Classroom.UnlockAsync(target.Id, targets, key);
        }
        catch (Exception ex)
        {
            overlayKeys.Settled(ex);
            if (overlayKeys.HasPending)
                Delivery.Text = "Hub buyruqni qabul qilgan bo‘lishi mumkin. Qayta bosish ayni so‘rovni takrorlaydi.";
            throw;
        }
        overlayKeys.Settled(null);
        if (session != hub || lesson?.Id != target.Id) return;
        live?.Apply(command);
        RenderRoster();
        RenderResults();
        Notice.Text = $"{CommandResults.TypeText(command.Type, Lang)} buyrug‘i {command.Targets.Length} ta kompyuterga yuborildi.";
    }

    private void OpenPanel_Click(object sender, RoutedEventArgs e)
    {
        if (session is not { } hub) return;
        try { Process.Start(HubPanel.StartInfo(hub.Origin))?.Dispose(); }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or ArgumentException)
        {
            Notice.Text = "Brauzerni ochib bo‘lmadi. Hub manzilini brauzerga qo‘lda kiriting.";
        }
    }

    // Ulashish davomida sarlavhada va vazifalar panelidagi belgida ko‘rinadi.
    private static readonly Lazy<ImageSource> SharingOverlay = new(() =>
    {
        var image = new DrawingImage(new GeometryDrawing(Brushes.Red, new Pen(Brushes.White, 2), new EllipseGeometry(new Point(8, 8), 7, 7)));
        image.Freeze();
        return image;
    });

    private void UpdateSharingBadge()
    {
        var sharing = broadcast?.Sender != null;
        Title = SharingBadge.Title(sharing);
        TaskbarBadge.Description = sharing ? SharingBadge.Active : "";
        TaskbarBadge.Overlay = sharing ? SharingOverlay.Value : null;
    }

    // Ikkinchi ishga tushirish mavjud oynani oldinga chiqaradi.
    internal void BringForward()
    {
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Show();
        Topmost = true;
        Topmost = false;
        Activate();
    }
}
