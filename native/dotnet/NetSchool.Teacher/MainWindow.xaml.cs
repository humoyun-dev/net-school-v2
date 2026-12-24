using System.ComponentModel;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using NetSchool.Client;

namespace NetSchool.Teacher;

public partial class MainWindow : Window
{
    private TeacherSession? session;
    private SessionProfile? profile;
    private Lesson? lesson;
    private bool lessonVerified;
    private sealed record MessageAttempt(Guid LessonId, string Text, Guid RequestId);
    private MessageAttempt? pendingMessage;
    private Guid? commandId;
    private bool busy;
    private CancellationTokenSource? loadingRooms;

    public MainWindow()
    {
        InitializeComponent();
        ShareProfile.ItemsSource = BroadcastProfile.Choices;
        UpdateControls();
        HubOrigin.Focus();
    }

    private async void SignIn_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        var password = Password.Password;
        Password.Clear();
        if (string.IsNullOrWhiteSpace(Username.Text) || password.Length == 0)
            throw new ArgumentException("Foydalanuvchi nomi va parolni kiriting.");

        var candidate = new TeacherSession(HubOrigin.Text);
        try
        {
            await candidate.SignInAsync(Username.Text.Trim(), password);
        }
        catch
        {
            candidate.Dispose();
            throw;
        }

        session = candidate;
        SignInPanel.Visibility = Visibility.Collapsed;
        ClassroomPanel.Visibility = Visibility.Visible;
        Account.Text = session.Origin.Authority;
        await LoadRoomsAsync();
    });

    private async void RetryRooms_Click(object sender, RoutedEventArgs e) => await RunAsync(LoadRoomsAsync);

    private async Task LoadRoomsAsync()
    {
        var hub = session!;
        StopFollowing();
        ResetRoster();
        ClearLesson();
        Rooms.ItemsSource = null;
        profile = null;
        RetryRooms.Visibility = Visibility.Visible;
        using var request = new CancellationTokenSource();
        loadingRooms = request;
        SessionProfile account;
        AssignedRoom[] rooms;
        try
        {
            account = await hub.Classroom.GetSessionAsync(request.Token);
            rooms = await AssignedRoom.LoadAsync(hub.Classroom, account, request.Token);
            request.Token.ThrowIfCancellationRequested();
            if (session != hub) return;
        }
        finally { loadingRooms = null; }
        profile = account;
        Account.Text = $"{account.User.DisplayName} · {hub.Origin.Authority}";
        RetryRooms.Visibility = Visibility.Collapsed;
        if (profile.User.MustChangePassword)
        {
            Notice.Text = "Parolingizni hubning veb-panelida almashtiring va qayta kiring.";
            return;
        }
        if (!profile.Assignments.Any(a => a.Role == "teacher" && a.SiteId.HasValue))
        {
            Notice.Text = "Bu hisobga o‘qituvchi roli berilmagan.";
            return;
        }

        Rooms.ItemsSource = rooms;
        if (rooms.Length == 0)
        {
            Notice.Text = "Sizga biriktirilgan xona yo‘q.";
            return;
        }
        if (rooms.Length > 1)
        {
            LessonDetails.Text = "Darsni ko‘rish uchun xonani tanlang.";
            return;
        }
        Rooms.SelectedIndex = 0;
        await LoadLessonAsync();
    }

    private async void SignOut_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        StopFollowing();
        ResetRoster();
        StopPreview("Hisobdan chiqish boshlandi.");
        await broadcastWork;
        await session!.SignOutAsync();
        await EndSessionAsync();
        Notice.Text = "Hisobdan chiqdingiz.";
    });

    private async Task EndSessionAsync()
    {
        StopFollowing();
        ResetRoster();
        rosterSessionExpired = false;
        loadingRooms?.Cancel();
        StopPreview("Sessiya tugadi.");
        await broadcastWork;
        session?.Dispose();
        session = null;
        profile = null;
        Rooms.ItemsSource = null;
        RetryRooms.Visibility = Visibility.Collapsed;
        ClearLesson();
        Account.Text = "";
        Username.Clear();
        Password.Clear();
        ClassroomPanel.Visibility = Visibility.Collapsed;
        SignInPanel.Visibility = Visibility.Visible;
    }

    private async void Room_Changed(object sender, SelectionChangedEventArgs e)
    {
        selection.Set([]);
        StopFollowing();
        ResetRoster();
        if (busy) return;
        ClearLesson();
        if (Rooms.SelectedItem is AssignedRoom) await RunAsync(LoadLessonAsync);
    }

    private async void RefreshLesson_Click(object sender, RoutedEventArgs e) => await RunAsync(LoadLessonAsync);

    private Task LoadLessonAsync() => LoadLessonAsync(default);

    private async Task LoadLessonAsync(CancellationToken cancellation)
    {
        if (Rooms.SelectedItem is not AssignedRoom selected || session is not { } hub || profile is not { } account) return;
        bool IsCurrent() => ReferenceEquals(Rooms.SelectedItem, selected) && session == hub &&
            profile?.OrganizationId == account.OrganizationId && profile.User.Id == account.User.Id;
        ResetRoster();
        lessonVerified = false;
        ResetHelp();
        LessonDetails.Text = "Faol dars tekshirilmoqda…";
        try
        {
            var (fresh, snapshot) = await HelpRequestSelection.ReadRoomAsync(hub.Classroom, account.OrganizationId,
                account.User.Id, selected, cancellation);
            cancellation.ThrowIfCancellationRequested();
            if (IsCurrent())
            {
                ShowRoom(selected, fresh, snapshot);
                _ = roster.RefreshAsync(hub.Classroom, fresh, selected, snapshot.Lesson?.SiteId,
                    IsCurrent, ShowRoster, RosterSessionExpired);
            }
        }
        finally
        {
            if (IsCurrent() && !lessonVerified)
            {
                StopPreview("Dars holati tasdiqlanmadi.");
                LessonDetails.Text = "Dars holati tekshirilmadi. Darsni yangilang.";
            }
        }
    }

    private void ShowRoom(AssignedRoom selected, SessionProfile fresh, RoomSnapshot snapshot)
    {
        var current = snapshot.Lesson;
        if (current?.Id != lesson?.Id || current?.SiteId != lesson?.SiteId || current?.TeacherUserId != lesson?.TeacherUserId)
            ClearLesson();
        profile = fresh;
        lesson = current;
        lessonVerified = true;
        if (current != null) selection.Keep(current.DeviceIds);
        LessonDetails.Text = current == null ? "Bu xonada faol dars yo‘q." :
            $"{current.Title ?? "Faol dars"} · {current.DeviceIds.Length} ta qurilma · " +
            $"tugash vaqti {current.ScheduledEndAt.ToLocalTime():t}";
        if (!CanPreview || (current != null && preview?.AcceptsRecipients(current) == false)) StopPreview("Dars ruxsati tugadi.");
        if (current == null && selected.SiteId == null)
            Notice.Text = "Dars boshlash uchun xonaning filiali katalogda tasdiqlanishi kerak.";
        if (current != null && !CanSend)
            Notice.Text = "Xabarni darsni ochgan o‘qituvchi yuborishi mumkin.";
        if (current != null) ShowHelp(snapshot.HelpRequests);
        EnsureFollowing();
        RenderRoster();
        RenderResults();
    }

    private void ClearLesson()
    {
        StopPreview("Dars yoki xona o‘zgardi.");
        lesson = null;
        lessonVerified = false;
        ResetHelp();
        pendingMessage = null;
        pendingChange = null;
        LessonTitle.Clear();
        LessonDuration.Text = "45";
        LessonActionStatus.Text = "";
        commandId = null;
        Message.Clear();
        Delivery.Text = "";
        LessonDetails.Text = "";
        LockMessage.Clear();
        CommandSummary.Text = "";
        overlayKeys.Clear();
    }

    private bool CanSend => lessonVerified && lesson != null && profile != null &&
        lesson.TeacherUserId == profile.User.Id && Rooms.SelectedItem is AssignedRoom selected && selected.Matches(profile, lesson);

    private async void Send_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        if (!CanSend || string.IsNullOrWhiteSpace(Message.Text)) return;
        // Noaniq javobdan keyin matn va kalit aynan shu dars uchun saqlanadi.
        var attempt = pendingMessage ??= new(lesson!.Id, Message.Text, Guid.NewGuid());
        commandId = null;
        Delivery.Text = "";
        try
        {
            var command = await session!.Classroom.SendMessageAsync(attempt.LessonId, attempt.Text, attempt.RequestId);
            ShowCommand(command);
            pendingMessage = null;
            Message.Clear();
        }
        catch (HubRequestException ex) when ((int?)ex.StatusCode is >= 400 and < 500 &&
            ex.StatusCode != HttpStatusCode.RequestTimeout)
        {
            pendingMessage = null;
            throw;
        }
        finally
        {
            if (pendingMessage != null)
                Delivery.Text = "Hub xabarni qabul qilgan bo‘lishi mumkin. Qayta yuborishda ayni so‘rov ishlatiladi.";
        }
    });

    private async void RefreshCommand_Click(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        if (commandId is Guid id) ShowCommand(await session!.Classroom.GetCommandAsync(id));
    });

    private void ShowCommand(ClassroomCommand command)
    {
        if (command.Id == Guid.Empty || command.LessonId != lesson?.Id || command.Type != "message.show")
            throw new InvalidDataException("Javob tanlangan darsdagi xabarga mos kelmadi.");
        commandId = command.Id;
        live?.Apply(command);
        RenderRoster();
        RenderResults();
        Delivery.Text = $"Xabar {command.Id:D}\n" + string.Join(" · ", command.Summary.Select(entry =>
            $"{CommandResults.StatusText(entry.Key, null, Lang)}: {entry.Value}"));
    }

    private void Message_Changed(object sender, TextChangedEventArgs e)
    {
        if (IsInitialized) UpdateControls();
    }

    private void UpdateControls()
    {
        UpdatePreviewControls();
        UpdateLessonControls();
        UpdateHelpButton();
        UpdateOverlayControls();
        RefreshLesson.IsEnabled = Rooms.SelectedItem is AssignedRoom;
        Message.IsEnabled = CanSend;
        Message.IsReadOnly = pendingMessage != null;
        Send.IsEnabled = CanSend && !string.IsNullOrWhiteSpace(Message.Text);
        Send.Content = pendingMessage == null ? "Xabarni yuborish" : "Ayni xabarni qayta yuborish";
        RefreshCommand.IsEnabled = commandId != null;
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        Actions.IsEnabled = false;
        UpdatePreviewControls();
        Notice.Text = "Hub javobi kutilmoqda…";
        try
        {
            await action();
            if (Notice.Text == "Hub javobi kutilmoqda…") Notice.Text = "";
        }
        catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            bool signedIn = session != null;
            await EndSessionAsync();
            Notice.Text = signedIn ? "Sessiya tugadi. Qayta kiring." : "Login yoki parol qabul qilinmadi.";
        }
        catch (HubRequestException ex)
        {
            if (ex.StatusCode == HttpStatusCode.Forbidden) StopPreview("Hub ruxsatni rad etdi.");
            Notice.Text = $"Hub so‘rovni rad etdi ({(int)ex.StatusCode!}, {ex.Code}). {ex.Reason}";
        }
        catch (HttpRequestException ex)
        {
            StopPreview("Hub ulanishi tasdiqlanmadi.");
            Notice.Text = ex.StatusCode is { } status ? $"Hub HTTP {(int)status} qaytardi." :
                "Hubga ulanib bo‘lmadi. Manzil, tarmoq va sertifikat ishonchini tekshiring.";
        }
        catch (OperationCanceledException)
        {
            StopPreview("Hub javobini kutish vaqti tugadi.");
            Notice.Text = "Hub javobini kutish vaqti tugadi.";
        }
        catch (Exception ex) when (ex is JsonException or InvalidDataException)
        {
            StopPreview("Hub javobi tasdiqlanmadi.");
            Notice.Text = ex is InvalidDataException ? ex.Message : "Hub javobi kutilgan formatga mos kelmadi.";
        }
        catch (Exception ex) when (ex is ArgumentException or IOException)
        {
            Notice.Text = ex.Message;
        }
        finally
        {
            if (rosterSessionExpired)
            {
                await EndSessionAsync();
                Notice.Text = "Sessiya tugadi. Qayta kiring.";
            }
            busy = false;
            Actions.IsEnabled = true;
            UpdateControls();
            // Buyruq yoki dars almashuvi band paytda kelgan bo‘lsa, holat endi tasdiqlanadi.
            if (reloadPending && session != null)
            {
                reloadPending = false;
                _ = ReloadFromLiveAsync();
            }
        }
    }

    protected override async void OnClosing(CancelEventArgs e)
    {
        ResetRoster();
        StopPreview("Oyna yopilmoqda.");
        if (busy || session != null) e.Cancel = true;
        base.OnClosing(e);
        if (!e.Cancel) return;
        if (busy)
        {
            loadingRooms?.Cancel();
            changingLesson?.Cancel();
            checkingHelp?.Cancel();
            Notice.Text = "Joriy so‘rov tugagach oynani yopishingiz mumkin.";
            return;
        }
        if (session == null) return;

        await RunAsync(async () =>
        {
            await broadcastWork;
            await session.SignOutAsync();
            await EndSessionAsync();
        });
        if (session != null && MessageBox.Show(this, Notice.Text +
                "\nSessiya hubda ochiq qolishi mumkin. Baribir yopilsinmi?", Title,
                MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes) return;
        session?.Dispose();
        session = null;
        _ = Dispatcher.InvokeAsync(Close);
    }
}
