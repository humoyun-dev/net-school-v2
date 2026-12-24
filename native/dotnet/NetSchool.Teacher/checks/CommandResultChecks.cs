using System.Net;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text.Json;
using NetSchool.Client;
using NetSchool.Device;
using NetSchool.Teacher;

// D03: buyruq natijalari matni, jonli holat, uzilgandan keyin davom etish va panel/yagona nusxa qoidalari.
internal static class CommandResultChecks
{
    private static readonly string[] Statuses = ["pending", "sent", "acknowledged", "succeeded", "failed", "expired", "cancelled"];

    internal static async Task RunAsync([CallerFilePath] string source = "")
    {
        StatusTexts();
        DeviceRows();
        Targets();
        Selection();
        await LiveFollowingAsync();
        await StaleCursorAsync();
        await ReconnectAsync();
        await SessionExpiredAsync();
        await FollowerSurvivesAsync();
        OverlayRetryKeys();
        PanelAndBadge();
        NoEmbeddedBrowser(Path.GetDirectoryName(Path.GetDirectoryName(source))!);
        await SingleInstanceAsync();
        Console.WriteLine("Buyruq natijalari, jonli yangilanish, panelni ochish va yagona nusxa tekshirildi.");
    }

    private static void Check(bool ok, string what)
    {
        if (!ok) throw new Exception($"CommandResultChecks: {what}");
    }

    private static void StatusTexts()
    {
        foreach (var lang in new[] { "uz", "ru", "en" })
        {
            var texts = Statuses.Select(s => CommandResults.StatusText(s, null, lang)).ToArray();
            Check(texts.All(t => t.Length > 0 && !Statuses.Contains(t)) && texts.Distinct().Count() == Statuses.Length,
                $"{lang}: har holat o‘z matniga aylanishi kerak");
            foreach (var reason in new[] { "unsupported", "permission_required", "error" })
                Check(CommandResults.StatusText("failed", reason, lang).StartsWith(CommandResults.StatusText("failed", null, lang)) &&
                    CommandResults.StatusText("failed", reason, lang).Contains('('), $"{lang}: xato sababi ko‘rinishi kerak ({reason})");
            Check(CommandResults.StatusText("succeeded", "error", lang) == CommandResults.StatusText("succeeded", null, lang),
                "sabab faqat xato holatiga qo‘shiladi");
            foreach (var type in new[] { "message.show", "overlay.lock", "overlay.unlock", "file.deliver" })
                Check(CommandResults.TypeText(type, lang).Length > 0 && CommandResults.TypeText(type, lang) != type, $"{lang}: buyruq turi {type}");
        }
        Check(CommandResults.StatusText("failed", "permission_required", "uz") == "Xato (ruxsat kerak)", "uz sabab matni");
        Check(CommandResults.StatusText("expired", null, "uz") == "Muddat o‘tdi", "uz expired");
        Check(CommandResults.StatusText("noma’lum", null, "uz") == "noma’lum", "noma’lum holat o‘zgarishsiz qoladi");
        Check(CommandResults.Language("ru-RU") == "ru" && CommandResults.Language("en-US") == "en" &&
            CommandResults.Language("uz-Latn-UZ") == "uz" && CommandResults.Language("de-DE") == "uz", "til tanlash");
    }

    private static ClassroomCommand Command(string type, long sequence, params (Guid Device, string Status, string? Reason)[] targets)
    {
        var at = DateTimeOffset.Parse("2026-12-01T10:00:00Z");
        var list = targets.Select(t => new CommandTarget(t.Device, t.Status, t.Reason, at)).ToArray();
        return new(Guid.NewGuid(), Guid.NewGuid(), type, sequence.ToString(), at, at.AddMinutes(1), list,
            Statuses.ToDictionary(s => s, s => list.Count(t => t.Status == s)));
    }

    private static void DeviceRows()
    {
        Guid a = Guid.NewGuid(), b = Guid.NewGuid(), c = Guid.NewGuid();
        var lockAll = Command("overlay.lock", 7, (a, "succeeded", null), (b, "failed", "permission_required"));
        var unlockA = Command("overlay.unlock", 9, (a, "pending", null));
        var older = Command("message.show", 3, (c, "expired", null));
        var latest = CommandResults.LatestPerDevice([unlockA, lockAll, older], "uz");
        Check(latest[a] == "Ochish: Kutmoqda" && latest[b] == "Bloklash: Xato (ruxsat kerak)" && latest[c] == "Xabar: Muddat o‘tdi",
            "qurilmadagi eng yangi buyruq natijasi");
        Check(CommandResults.SummaryText(lockAll, "uz") == "Bloklash · Bajarildi: 1 · Xato: 1", "buyruq jami");

        RosterRow[] roster = [new("PC-1", "aloqada", "aloqada", a), new("PC-2", "aloqada", "aloqada", b), new("PC-4", "aloqada", "aloqada", Guid.NewGuid())];
        var rows = CommandResults.Rows(roster, [lockAll, unlockA], "uz");
        Check(rows.Length == 3 && rows[0].Result == "Ochish: Kutmoqda" && rows[1].Result.StartsWith("Bloklash: Xato") && rows[2].Result == "—",
            "ro‘yxat ustunida natija");
        // Keyingi xabar qulf holatini yashirmaydi: qulf alohida, eng yangi overlay buyrug‘idan olinadi.
        var later = Command("message.show", 12, (a, "succeeded", null), (b, "succeeded", null));
        var shown = CommandResults.Rows(roster, [lockAll, unlockA, later], "uz");
        Check(shown[0].Result == "Xabar: Bajarildi" && shown[0].Lock == "Ochish: Kutmoqda" && shown[1].Lock.StartsWith("Bloklash: Xato") &&
            shown[2].Lock == "—", "qulf ko‘rsatkichi xabardan keyin ham saqlanadi");
    }

    private static void Targets()
    {
        Guid a = Guid.NewGuid(), b = Guid.NewGuid();
        var at = DateTimeOffset.UtcNow;
        var lesson = new Lesson(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), null, "active", at, at.AddHours(1), null, null, [a, b]);
        Check(CommandResults.Targets([], lesson) == null, "tanlov yo‘q: darsdagi barcha qurilmalar");
        Check(CommandResults.Targets([b], lesson) is [var only] && only == b, "tanlangan qator");
        try { CommandResults.Targets([a, Guid.NewGuid()], lesson); }
        catch (ArgumentException) { return; }
        throw new Exception("CommandResultChecks: darsga kirmagan qurilma nishon bo‘lib qoldi");
    }

    // Dars yangilanganda darsda qolgan kompyuterlar tanlovda qoladi; tanlov o‘zidan-o‘zi butun sinfga kengaymaydi.
    private static void Selection()
    {
        Guid a = Guid.NewGuid(), b = Guid.NewGuid(), c = Guid.NewGuid();
        var at = DateTimeOffset.UtcNow;
        var lesson = new Lesson(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), null, "active", at, at.AddHours(1), null, null, [b, c]);
        var selection = new RosterSelection();
        selection.Keep(lesson.DeviceIds);
        Check(!selection.Lost && selection.Targets(lesson) == null, "hech kim tanlanmagan: butun sinf, yangilash buni o‘zgartirmaydi");
        selection.Set([a, b]);
        selection.Keep(lesson.DeviceIds);
        Check(selection.Count == 1 && selection.Contains(b) && !selection.Lost && selection.Targets(lesson) is [var kept] && kept == b, "darsda qolgan kompyuter tanlovda qoladi");
        selection.Keep([a, c]);
        selection.Keep(lesson.DeviceIds);
        Check(selection.Lost && selection.Count == 0, "tanlanganlarning hammasi chiqib ketdi");
        var refused = false;
        try { selection.Targets(lesson); }
        catch (ArgumentException) { refused = true; }
        Check(refused, "tanlangan kompyuterlar chiqib ketsa buyruq butun sinfga ketmaydi");
        Check(selection.Targets(lesson) == null, "xabardan keyingi ikkinchi bosish: o‘qituvchi butun sinfni o‘zi tanladi");
        selection.Set([a]);
        selection.Keep(lesson.DeviceIds);
        selection.Set([c]);
        Check(!selection.Lost && selection.Targets(lesson) is [var chosen] && chosen == c, "yangi tanlov holatni tozalaydi");
    }

    private sealed class Script(Func<HttpRequestMessage, HttpResponseMessage> reply) : HttpMessageHandler
    {
        internal readonly List<string> Paths = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Paths.Add(request.RequestUri!.PathAndQuery);
            return Task.FromResult(reply(request));
        }
    }

    private static readonly Guid Room = Guid.NewGuid();

    private static HttpResponseMessage Json(object body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = JsonContent.Create(body) };

    private static object LessonJson(Guid id, Guid[] devices) => new
    {
        id, siteId = Guid.Parse("00000000-0000-0000-0000-0000000000a1"), roomId = Room,
        teacherUserId = Guid.Parse("00000000-0000-0000-0000-0000000000b1"), title = (string?)null, status = "active",
        startedAt = "2026-12-01T10:00:00Z", scheduledEndAt = "2026-12-01T11:00:00Z", endedAt = (string?)null,
        endReason = (string?)null, deviceIds = devices
    };

    private static object CommandJson(Guid id, Guid lesson, string seq, Guid device, string status, string? reason = null) => new
    {
        id, lessonId = lesson, type = "overlay.lock", sequence = seq, issuedAt = "2026-12-01T10:00:00Z",
        expiresAt = "2026-12-01T10:01:00Z",
        targets = new[] { new { deviceId = device, status, reason, updatedAt = "2026-12-01T10:00:01Z" } },
        summary = new Dictionary<string, int>()
    };

    private static object Page(string cursor, bool resync, object[] events, object? snapshot = null) =>
        snapshot == null ? new { cursor, resync, events } : new { cursor, resync, snapshot, events };

    private static object Snapshot(object? lesson, object[] commands) =>
        new { lesson, commands, remoteSessions = Array.Empty<object>(), helpRequests = Array.Empty<object>() };

    private static object Event(long seq, string type, Guid? lesson, object data) =>
        new { seq = seq.ToString(), type, at = "2026-12-01T10:00:05Z", lessonId = lesson, data };

    private static ClassroomClient Hub(Script script) =>
        new(new HttpClient(script) { BaseAddress = new Uri("https://hub.test") });

    private static async Task Follow(ClassroomClient hub, RoomLiveState state, Func<bool> stop, List<TimeSpan>? delays = null,
        Action? changed = null, Action? expired = null)
    {
        using var cts = new CancellationTokenSource();
        int changes = 0;
        await LiveFollower.RunAsync(hub, Room, state, () => { changed?.Invoke(); changes++; if (stop()) cts.Cancel(); }, () => { expired?.Invoke(); cts.Cancel(); },
            new Backoff(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(30), new Random(1)),
            (span, token) => { delays?.Add(span); if (stop()) cts.Cancel(); return Task.CompletedTask; }, cts.Token);
    }

    // Snapshot, command.created, target_updated, failed uchun sabab va yordam so‘rovi voqealari bitta holatga yig‘iladi.
    private static async Task LiveFollowingAsync()
    {
        Guid device = Guid.NewGuid(), lesson = Guid.NewGuid(), command = Guid.NewGuid(), help = Guid.NewGuid();
        int polls = 0;
        var script = new Script(request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            if (path == $"/api/v1/events?roomId={Room:D}")
                return Json(Page("10", true, [], Snapshot(LessonJson(lesson, [device]), [])));
            if (path == $"/api/v1/events?roomId={Room:D}&after=10&wait=25")
            {
                polls++;
                return Json(Page("13", false, [
                    Event(11, "command.created", lesson, new { commandId = command, type = "overlay.lock", targets = 1, pending = 1 }),
                    Event(12, "command.target_updated", lesson, new { commandId = command, deviceId = device, status = "failed" }),
                    Event(13, "help_request.raised", lesson, new { helpRequestId = help, deviceId = device })]));
            }
            if (path == $"/api/v1/commands/{command:D}")
                return Json(CommandJson(command, lesson, "21", device, "failed", "permission_required"));
            throw new Exception($"Kutilmagan so‘rov: {path}");
        });
        var state = new RoomLiveState();
        await Follow(Hub(script), state, () => state.Cursor == "13" && state.MissingCommands.Count == 0);
        var stored = state.Commands.Single();
        Check(stored.Targets[0].Reason == "permission_required" && stored.Summary["failed"] == 1 && stored.Summary["pending"] == 0,
            "failed nishon sababi GET /commands orqali to‘ldiriladi");
        Check(state.HelpRequests.Single() is { Id: var id, DeviceId: var by } && id == help && by == device, "yordam so‘rovi voqeadan");
        Check(state.Lesson?.Id == lesson && polls == 1, "dars va bitta long-poll");
    }

    // Hub kursor eskirganini resync bilan bildiradi: holat to‘liq almashadi. Boshqa dars boshlansa, kursorsiz qayta yuklanadi.
    private static async Task StaleCursorAsync()
    {
        Guid device = Guid.NewGuid(), first = Guid.NewGuid(), second = Guid.NewGuid(), oldCommand = Guid.NewGuid(), newCommand = Guid.NewGuid();
        var state = new RoomLiveState();
        state.Apply(RoomPage(Page("5", true, [], Snapshot(LessonJson(first, [device]), [CommandJson(oldCommand, first, "1", device, "succeeded")]))));
        Check(state.Cursor == "5" && state.Commands.Count == 1, "boshlang‘ich snapshot");

        // Takroriy (seq <= oxirgi) voqea qayta qo‘llanmaydi.
        state.Apply(RoomPage(Page("6", false, [Event(5, "command.target_updated", first, new { commandId = oldCommand, deviceId = device, status = "failed" })])));
        Check(state.Commands.Single().Targets[0].Status == "succeeded" && state.Cursor == "6", "takroriy voqea e’tiborsiz");

        state.Apply(RoomPage(Page("20", true, [], Snapshot(LessonJson(first, [device]), [CommandJson(newCommand, first, "2", device, "pending")]))));
        Check(state.Cursor == "20" && state.Commands.Single().Id == newCommand, "eskirgan kursor: holat to‘liq qayta yuklandi");

        state.Apply(RoomPage(Page("21", false, [Event(21, "lesson.started", second, new { })])));
        Check(state.Cursor == null && state.Lesson == null && state.Commands.Count == 0, "boshqa dars boshlandi: kursor bekor");

        // Kursor null bo‘lgach follower kursorsiz (snapshot) so‘raydi.
        var paths = new List<string>();
        var script = new Script(request =>
        {
            paths.Add(request.RequestUri!.PathAndQuery);
            return Json(Page("30", true, [], Snapshot(LessonJson(second, [device]), [])));
        });
        await Follow(Hub(script), state, () => state.Cursor == "30");
        Check(paths.Count == 1 && paths[0] == $"/api/v1/events?roomId={Room:D}" && state.Lesson?.Id == second, "kursorsiz qayta yuklash");

        state.Apply(RoomPage(Page("31", false, [Event(31, "lesson.ended", second, new { })])));
        Check(state.Lesson is { Status: "ended" } && state.Commands.Count == 0, "dars tugadi");
    }

    private static RoomEventsPage RoomPage(object value) =>
        JsonSerializer.Deserialize<RoomEventsPage>(JsonSerializer.Serialize(value), new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

    // Uzilishdan keyin oxirgi seq dan davom etiladi, kutish Backoff bilan cheklanadi va muvaffaqiyatda qayta boshlanadi.
    private static async Task ReconnectAsync()
    {
        Guid device = Guid.NewGuid(), lesson = Guid.NewGuid();
        var calls = new List<string>();
        int failures = 0;
        var script = new Script(request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            calls.Add(path);
            if (!path.Contains("after=")) return Json(Page("40", true, [], Snapshot(LessonJson(lesson, [device]), [])));
            if (failures++ < 3)
                return failures == 2 ? throw new HttpRequestException("uzildi") : Json(new { error = new { code = "unavailable", message = "x" } }, HttpStatusCode.ServiceUnavailable);
            return Json(Page("41", false, [Event(41, "help_request.raised", lesson, new { helpRequestId = Guid.NewGuid(), deviceId = device })]));
        });
        var state = new RoomLiveState();
        var delays = new List<TimeSpan>();
        await Follow(Hub(script), state, () => state.HelpRequests.Count == 1, delays);
        Check(delays.Count == 3 && delays[0] < TimeSpan.FromSeconds(1) && delays[1] < TimeSpan.FromSeconds(2) && delays[2] < TimeSpan.FromSeconds(4) &&
            delays.All(d => d < TimeSpan.FromSeconds(30)), "qayta urinishlar Backoff oralig‘ida");
        Check(calls.Skip(1).All(p => p == $"/api/v1/events?roomId={Room:D}&after=40&wait=25"), "uzilgandan keyin ayni kursordan davom etish");
        Check(state.Cursor == "41", "kursor yangilandi");
    }

    // Kutilmagan istisno (changed() yoki ArgumentException) kuzatuvni o‘ldirmaydi: Backoff bilan davom etadi.
    // Bo‘sh javob (hub wait ni e’tiborsiz qoldirsa) ham kamida 250 ms kutish bilan takrorlanadi.
    private static async Task FollowerSurvivesAsync()
    {
        Guid device = Guid.NewGuid(), lesson = Guid.NewGuid();
        int polls = 0, throws = 0;
        var script = new Script(request =>
        {
            if (!request.RequestUri!.Query.Contains("after=")) return Json(Page("50", true, [], Snapshot(LessonJson(lesson, [device]), [])));
            polls++;
            return polls switch
            {
                1 => Json(Page("50", false, [])),
                _ => Json(Page("51", false, [Event(51, "help_request.raised", lesson, new { helpRequestId = Guid.NewGuid(), deviceId = device })]))
            };
        });
        var state = new RoomLiveState();
        var delays = new List<TimeSpan>();
        await Follow(Hub(script), state, () => state.HelpRequests.Count == 1, delays, changed: () =>
        {
            if (throws++ == 0) throw new ArgumentException("UI xatosi");
        });
        Check(throws >= 2, "changed() istisnosidan keyin kuzatuv davom etdi");
        Check(delays.Contains(TimeSpan.FromMilliseconds(250)) && state.Cursor == "51", "bo‘sh javobdan keyin kamida 250 ms kutish");
    }

    // Aniq noaniqlik qoidasi (veb intent.ts bilan bir xil): tarmoq xatosi/5xx dan keyin kalit saqlanadi, muvaffaqiyat yoki 4xx dan keyin yangilanadi.
    private static void OverlayRetryKeys()
    {
        Guid lessonId = Guid.NewGuid(), a = Guid.NewGuid(), b = Guid.NewGuid();
        var keys = new OverlayKeys();
        var first = keys.KeyFor(lessonId, "overlay.lock", "Diqqat", [a, b]);
        keys.Settled(new TaskCanceledException("timeout"));
        Check(keys.KeyFor(lessonId, "overlay.lock", "Diqqat", [b, a]) == first, "kutish vaqti tugagach, ayni niyat ayni kalitni ishlatadi");
        keys.Settled(new HubRequestException(HttpStatusCode.ServiceUnavailable, "unavailable", "x", null, null));
        Check(keys.KeyFor(lessonId, "overlay.lock", "Diqqat", [a, b]) == first, "5xx dan keyin kalit saqlanadi");
        var other = keys.KeyFor(lessonId, "overlay.lock", "Diqqat", [a]);
        Check(other != first, "boshqa nishonlar to‘plami: yangi kalit");
        keys.Settled(null);
        Check(keys.KeyFor(lessonId, "overlay.lock", "Diqqat", [a]) != other, "muvaffaqiyatdan keyin yangi kalit");
        var denied = keys.KeyFor(lessonId, "overlay.unlock", null, null);
        keys.Settled(new HubRequestException(HttpStatusCode.Forbidden, "scope_denied", "x", null, null));
        Check(keys.KeyFor(lessonId, "overlay.unlock", null, null) != denied, "4xx dan keyin yangi kalit");
        var timed = keys.KeyFor(lessonId, "overlay.unlock", null, null);
        keys.Settled(new HubRequestException(HttpStatusCode.RequestTimeout, "timeout", "x", null, null));
        Check(keys.KeyFor(lessonId, "overlay.unlock", null, null) == timed, "408 noaniq natija: kalit saqlanadi");
        Check(keys.KeyFor(lessonId, "overlay.lock", "Diqqat", null) != timed && keys.KeyFor(Guid.NewGuid(), "overlay.lock", "Diqqat", null) != first,
            "boshqa tur yoki dars: yangi kalit");
    }

    private static async Task SessionExpiredAsync()
    {
        var script = new Script(_ => Json(new { error = new { code = "unauthenticated", message = "x" } }, HttpStatusCode.Unauthorized));
        bool expired = false;
        await Follow(Hub(script), new RoomLiveState(), () => false, expired: () => expired = true);
        Check(expired && script.Paths.Count == 1, "401 da sessiya tugadi va qayta urinilmaydi");
    }

    private static void PanelAndBadge()
    {
        var start = HubPanel.StartInfo(new Uri("https://hub.school.test:8443/"));
        Check(start.UseShellExecute && start.FileName == "https://hub.school.test:8443/", "panel standart brauzerda ochiladi");
        foreach (var bad in new[] { "http://hub.test/", "https://user@hub.test/" })
        {
            try { HubPanel.StartInfo(new Uri(bad)); }
            catch (ArgumentException) { continue; }
            throw new Exception("CommandResultChecks: yaroqsiz panel manzili qabul qilindi");
        }
        Check(SharingBadge.Title(false) == "NetSchool · O‘qituvchi" && SharingBadge.Title(true).Contains("ulashilmoqda") &&
            SharingBadge.Title(true) != SharingBadge.Title(false), "ulashish sarlavhasi");
    }

    // Brauzer vidjeti yo‘q: paket, havola va manbalarda (butun loyiha daraxti, bin/obj/checks dan tashqari) WebView2 yoki WebBrowser uchramasligi kerak.
    private static void NoEmbeddedBrowser(string project)
    {
        var forbidden = new[] { "WebView2", "WebBrowser", "Microsoft.Web" };
        var extensions = new[] { ".csproj", ".cs", ".xaml", ".props", ".targets", ".config", ".json", ".manifest", ".resx" };
        var skipped = new[] { "bin", "obj", "checks" };
        var roots = new[] { project, Path.GetFullPath(Path.Combine(project, "../NetSchool.Client")), Path.GetFullPath(Path.Combine(project, "../NetSchool.Media.Windows")) };
        int scanned = 0;
        foreach (var root in roots)
        {
            Check(Directory.Exists(root), $"{root} topilmadi");
            var pending = new Stack<string>([root]);
            while (pending.Count > 0)
            {
                var dir = pending.Pop();
                foreach (var child in Directory.EnumerateDirectories(dir).Where(d => !skipped.Contains(Path.GetFileName(d)))) pending.Push(child);
                foreach (var file in Directory.EnumerateFiles(dir).Where(f => extensions.Contains(Path.GetExtension(f))))
                {
                    scanned++;
                    Check(!forbidden.Any(File.ReadAllText(file).Contains), $"{Path.GetFileName(file)} ichida brauzer vidjeti bor");
                }
            }
        }
        Check(scanned > 25, "manba fayllari topildi");
    }

    private static async Task SingleInstanceAsync()
    {
        var name = $"Local\\NetSchool.Teacher.check-{Guid.NewGuid():N}";
        using var first = SingleInstance.Acquire(name);
        Check(first.IsFirst, "birinchi nusxa mutexni oladi");
        var shown = new TaskCompletionSource();
        using var stop = new CancellationTokenSource();
        var listening = first.ListenAsync(() => shown.TrySetResult(), stop.Token);
        using var second = SingleInstance.Acquire(name);
        Check(!second.IsFirst, "ikkinchi nusxa birinchi emas");
        Check(await SingleInstance.SignalFirstAsync(name, TimeSpan.FromSeconds(5)), "ikkinchi nusxa birinchisiga xabar beradi");
        await shown.Task.WaitAsync(TimeSpan.FromSeconds(5));
        stop.Cancel();
        try { await listening; } catch (OperationCanceledException) { }
        await BlockedDispatcherAsync();
    }

    // WPF Dispatcher oqimi OnStartup da bloklanadi: await davomi shu oqimga qaytmoqchi bo‘lsa, ikkinchi nusxa qotib qoladi.
    // Bu kontekst davomlarni hech qachon bajarmaydi (bloklangan Dispatcher kabi). Qotsa, tekshiruv vaqt bo‘yicha yiqiladi.
    private sealed class NeverPumpedContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) { }
        public override void Send(SendOrPostCallback d, object? state) { }
    }

    private static async Task BlockedDispatcherAsync()
    {
        var name = $"Local\\NetSchool.Teacher.check-{Guid.NewGuid():N}";
        using var first = SingleInstance.Acquire(name);
        using var stop = new CancellationTokenSource();
        int shown = 0;
        var listening = first.ListenAsync(() => Interlocked.Increment(ref shown), stop.Token);
        bool? signalled = null;
        var thread = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(new NeverPumpedContext());
            signalled = SingleInstance.SignalFirst(name, TimeSpan.FromSeconds(3));
        }) { IsBackground = true };
        thread.Start();
        var finished = await Task.Run(() => thread.Join(TimeSpan.FromSeconds(10)));
        Check(finished && signalled == true, "bloklangan Dispatcher da ikkinchi nusxa qotib qoldi (SignalFirst)");
        stop.Cancel();
        try { await listening; } catch (OperationCanceledException) { }
    }
}
