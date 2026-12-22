using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;
using Windows.Graphics.Capture;

namespace NetSchool.Teacher;

public partial class MainWindow
{
    private PreviewLease? preview;
    private CaptureFrames? capture;
    private bool stoppingPreview;
    private bool mediaEnabled;

    private bool CanPreview => CanSend && lesson!.ScheduledEndAt > DateTimeOffset.UtcNow &&
        profile!.RoomIds.Contains(lesson.RoomId) && !profile.User.MustChangePassword;

    private async void StartPreview_Click(object sender, RoutedEventArgs e)
    {
        if (busy || preview != null || session == null || !CanPreview) return;
        var hub = session;
        using var run = new PreviewLease(profile!.OrganizationId, profile.User.Id, lesson!.SiteId, lesson.RoomId, lesson.Id);
        preview = run;
        stoppingPreview = false;
        mediaEnabled = false;
        var token = run.Token;
        using var onExpiry = token.Register(() => Dispatcher.InvokeAsync(() =>
            StopPreview(run, "Dars yoki ulanish tasdig‘ining muddati tugadi.")));
        Task monitor = Task.CompletedTask;
        try
        {
            UpdatePreviewControls();
            PreviewStatus.Text = "Dars tekshirilmoqda…";
            if (!GraphicsCaptureSession.IsSupported())
                throw new InvalidOperationException("Bu Windows tizimida ekran tanlash ishlamaydi.");
            if (!run.Confirm(profile, lesson, DateTimeOffset.UtcNow))
                throw new OperationCanceledException(token);
            await run.VerifyAsync(hub.Classroom);
            token.ThrowIfCancellationRequested();

            mediaEnabled = await hub.Classroom.IsMediaEnabledAsync(token);
            token.ThrowIfCancellationRequested();
            var picker = new GraphicsCapturePicker();
            WinRT.Interop.InitializeWithWindow.Initialize(picker, new WindowInteropHelper(this).Handle);
            PreviewStatus.Text = "Mahalliy ko‘rik uchun oynani yoki ekranni tanlang.";
            monitor = MonitorPreviewAsync(hub, run);
            var item = await picker.PickSingleItemAsync().AsTask(token);
            token.ThrowIfCancellationRequested();
            if (item == null)
            {
                StopPreview(run, "Tanlash bekor qilindi.");
                return;
            }

            void ItemClosed(GraphicsCaptureItem source, object args)
            {
                Dispatcher.InvokeAsync(() => StopPreview(run, "Tanlangan manba yopildi."), DispatcherPriority.Send);
                // WinRT hodisasi boshqa oqimdan kelsa ham media bekor qilish signalini darhol oladi.
                try { run.Stop(); }
                catch (ObjectDisposedException) { /* Yopilgan ko‘rikka kechikkan hodisa. */ }
            }
            item.Closed += ItemClosed;
            try
            {
                await run.VerifyAsync(hub.Classroom);
                token.ThrowIfCancellationRequested();
                using var frames = new CaptureFrames(item);
                capture = frames;
                PreviewStatus.Text = "Mahalliy ko‘rik · birinchi kadr kutilmoqda…";
                await frames.RenderAsync(PresentFrame, () => broadcast?.Sender?.Profile.Fps ?? 8, token);
            }
            finally
            {
                capture = null;
                item.Closed -= ItemClosed;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            StopPreview(run, "Mahalliy ko‘rik uchun ruxsat tugadi.");
        }
        catch (Exception ex)
        {
            StopPreview(run, $"Mahalliy ko‘rik to‘xtadi. {ex.Message}");
        }
        finally
        {
            StopPreview(run, "Mahalliy ko‘rik tugadi.");
            await Task.WhenAll(monitor, broadcastWork);
            preview = null;
            UpdatePreviewControls();
        }
    }

    private async Task MonitorPreviewAsync(TeacherSession hub, PreviewLease run)
    {
        try
        {
            while (true)
            {
                await Task.Delay(PreviewLease.CheckInterval, run.Token);
                await run.VerifyAsync(hub.Classroom);
                UpdatePreviewControls();
            }
        }
        catch (OperationCanceledException) when (run.Token.IsCancellationRequested) { }
        catch (Exception)
        {
            StopPreview(run, "Hub ulanishi yoki dars ruxsati tasdiqlanmadi.");
        }
    }

    private void StopPreview_Click(object sender, RoutedEventArgs e) => StopPreview("Mahalliy ko‘rik to‘xtatildi.");

    private void StopPreview(string reason)
    {
        if (preview != null) StopPreview(preview, reason);
    }

    private void StopPreview(PreviewLease run, string reason)
    {
        if (preview != run || stoppingPreview) return;
        stoppingPreview = true;
        offer = null;
        run.Stop();
        if (broadcast != null) _ = broadcast.StopAsync();
        PreviewImage.Source = null;
        PreviewImage.Visibility = Visibility.Collapsed;
        PreviewStatus.Text = broadcast == null ? reason : $"Sinfga ulashish to‘xtatildi. {reason}";
        try { capture?.Stop(); }
        catch (System.Runtime.InteropServices.COMException ex)
        {
            PreviewStatus.Text = $"{reason} Windows seansni yopishda xato qaytardi (0x{ex.HResult:X8}).";
        }
        UpdatePreviewControls();
    }

    private void UpdatePreviewControls()
    {
        PreviewPanel.Visibility = session == null && preview == null ? Visibility.Collapsed : Visibility.Visible;
        SharePreview.Visibility = mediaEnabled && PreviewImage.Source != null && offer == null && broadcast == null
            ? Visibility.Visible : Visibility.Collapsed;
        SharePreview.IsEnabled = CanOfferShare;
        ShareConfirmation.Visibility = offer == null ? Visibility.Collapsed : Visibility.Visible;
        ConfirmShare.IsEnabled = CanOfferShare;
        StopLocalPreview.Content = broadcast == null ? "Ko‘rikni to‘xtatish" : "Ulashish va ko‘rikni to‘xtatish";
        StartPreview.IsEnabled = !busy && preview == null && CanPreview;
        StopLocalPreview.IsEnabled = preview != null && !stoppingPreview;
        UpdateSharingBadge();
    }

    protected override void OnStateChanged(EventArgs e)
    {
        base.OnStateChanged(e);
        if (WindowState == WindowState.Minimized) StopPreview("Oyna kichraytirildi. Mahalliy ko‘rik to‘xtadi.");
    }
}
