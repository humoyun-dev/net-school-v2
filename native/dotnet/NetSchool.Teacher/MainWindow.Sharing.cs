using System.IO;
using System.Windows;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using NetSchool.Client;

namespace NetSchool.Teacher;

public partial class MainWindow
{
    private sealed record ShareOffer(AssignedRoom Room, Lesson Lesson);
    private ShareOffer? offer;
    private BroadcastRun<TeacherBroadcast>? broadcast;
    private Task broadcastWork = Task.CompletedTask;

    private bool CanOfferShare => mediaEnabled && !busy && CanPreview && preview is { Token.IsCancellationRequested: false } &&
        !stoppingPreview && PreviewImage.Source != null && broadcast == null &&
        preview.CurrentLesson is { DeviceIds.Length: > 0 };

    private void OfferShare_Click(object sender, RoutedEventArgs e)
    {
        if (!CanOfferShare || offer != null || Rooms.SelectedItem is not AssignedRoom room ||
            profile == null || preview?.CurrentLesson is not { } target || !room.Matches(profile, target)) return;
        offer = new(room, target);
        ShareProfile.SelectedIndex = 0;
        ShareDestination.Text = $"Tanlangan tasvir shu darsga uzatilsinmi?\n" +
            $"Dars: {target.Title ?? "Faol dars"} ({target.Id:D})\n" +
            $"{room.Label}\nFilial ID: {target.SiteId:D}\nXona ID: {target.RoomId:D}\n" +
            $"Darsga biriktirilgan qurilmalar: {target.DeviceIds.Length}";
        UpdatePreviewControls();
    }

    private void CancelShare_Click(object sender, RoutedEventArgs e)
    {
        offer = null;
        UpdatePreviewControls();
    }

    private void ConfirmShare_Click(object sender, RoutedEventArgs e)
    {
        if (!CanOfferShare || offer is not { } shown || session is not { } hub || preview is not { } run ||
            ShareProfile.SelectedItem is not BroadcastProfile profile)
            return;
        offer = null;
        if (!ReferenceEquals(Rooms.SelectedItem, shown.Room) || this.profile == null ||
            !shown.Room.Matches(this.profile, shown.Lesson) || !run.ApproveRecipients(shown.Lesson))
        {
            PreviewStatus.Text = "Qabul qiluvchilar o‘zgardi. Ulashish uchun darsni qayta tasdiqlang.";
            UpdatePreviewControls();
            return;
        }
        var attempt = new BroadcastRun<TeacherBroadcast>(run.Token);
        broadcast = attempt;
        PreviewStatus.Text = "Ulashish uchun dars tekshirilmoqda va ulanish o‘rnatilmoqda…";
        UpdatePreviewControls();
        broadcastWork = ShareAsync(hub, run, shown, profile, attempt);
    }

    private async Task ShareAsync(TeacherSession hub, PreviewLease run, ShareOffer shown, BroadcastProfile profile,
        BroadcastRun<TeacherBroadcast> attempt)
    {
        var target = shown.Lesson;
        var consent = run.Token;
        void UpdateStatus()
        {
            UpdateSharingBadge();
            if (broadcast != attempt || preview != run || !ReferenceEquals(Rooms.SelectedItem, shown.Room) ||
                attempt.Sender?.EncoderLabel is not { } label) return;
            PreviewStatus.Text = $"Sinfga ulashilmoqda · {target.Title ?? "Faol dars"} · " +
                $"{shown.Room.Label} · {target.DeviceIds.Length} ta qurilma uchun · {profile} · {label}";
        }
        void BackendChanged() => Dispatcher.InvokeAsync(UpdateStatus, DispatcherPriority.Normal, consent);

        await attempt.RunAsync(() => run.VerifyAsync(hub.Classroom),
            token => TeacherBroadcast.StartAsync(hub.Classroom, hub.Origin, target.Id, profile, BackendChanged, token),
            child => child.Completion,
            () =>
            {
                UpdateStatus();
                // Manba shu paytda o‘zgarmayotgan bo‘lsa yangi kadr kelmaydi: ko‘rikdagi kadr birinchi bo‘lib yuboriladi.
                if (PreviewImage.Source is BitmapSource shownFrame) attempt.Sender?.Submit(shownFrame);
            },
            error => ShareFailed(run, error));
        broadcast = null;
        UpdatePreviewControls();
    }

    private void ShareFailed(PreviewLease run, Exception error)
    {
        if (preview != run || stoppingPreview) return;
        var detail = error switch
        {
            HubRequestException hubError => hubError.Code,
            FileNotFoundException => "media komponenti topilmadi",
            _ => error.GetType().Name
        };
        var message = $"Sinfga uzatish amalga oshmadi yoki uzildi ({detail}).";
        StopPreview(run, message);
        PreviewStatus.Text = message;
    }

    private void PresentFrame(BitmapSource frame)
    {
        bool first = PreviewImage.Source == null;
        PreviewImage.Source = frame;
        if (first)
        {
            PreviewImage.Visibility = Visibility.Visible;
            PreviewStatus.Text = "Mahalliy ko‘rik faol · tasvir faqat shu oynada.";
            UpdatePreviewControls();
        }

        if (broadcast?.Sender is { } sender && preview is { } run)
        {
            try { sender.Submit(frame); }
            catch (Exception ex) { ShareFailed(run, ex); }
        }
    }
}
