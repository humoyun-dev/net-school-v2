using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device;

// Ekransiz sinov agenti. stdout'da har qator bitta JSON.
//   request --profile <dir> --method <M> --path <p> [--body <json>]    bitta imzolangan so'rov
//   run --profile <dir> --state <dir> [--heartbeat-ms N] [--poll-wait S] [--capability-ms N]
//       [--thumbnails 1] [--recording-dir <dir> [--recording 1] [--recording-segment-ms N] [--legacy-users <dir> --legacy-root <dir>]]
//       agent sikli. stdout: {"type":"status"|"message"|"notice"|"thumbnail",...}. stdin (qator): `rendered <commandId>`,
//       `help raise`, `help withdraw`, `quit`. `--thumbnails`: ekran o'rniga sintetik kadr (`NSMARK-<n>`) yuboradi;
//       `{"type":"thumbnail","event":"connect"|"open"|"close","code":N}` qatorlari soket hayotini ko'rsatadi (kadr baytlari hech qachon).
//       `--recording-dir`: yozuv spool'i, arxivi va yuklovchisi (haqiqiy `SpoolUploader` + `HubRecordingUploader`) va saqlash muddati tozalagichi;
//       `--recording 1`: ekran o'rniga sintetik MP4 bo'laklari (`NSMARK-REC-<n>`) yozuvchisi, hubning `recordingLease` ruxsati bilan.
//       `{"type":"recording","event":"start"|"segment"|"stop"}` qatorlari yozuvchi hayotini ko'rsatadi (bo'lak baytlari hech qachon).
//       `--show 1`: o'qituvchi ekrani va o'quvchi taqdimoti (`ShowController`); oyna o'rniga stdout:
//       `{"type":"show","event":"open"|"close"|"confirm","showId":...,"role":"watch"|"publish","room":<token xonasi>,"canPublish":bool,"origin":...,"url":...}`.
//       Token hech qachon chiqarilmaydi (faqat xona nomi va rol). stdin: `show failed <showId>` (UI muvaffaqiyatsizligi), `show gone` (UI uzildi).
if (args is ["request", .. var requestArgs]) return await RequestAsync(requestArgs);
if (args is ["run", .. var runArgs]) return await RunAsync(runArgs);
Console.Error.WriteLine("Ishlatilishi: request --profile <dir> --method <M> --path <p> [--body <json>] | run --profile <dir> --state <dir>");
return 64;

static Dictionary<string, string>? Options(string[] rest)
{
    if (rest.Length % 2 != 0) return null;
    var options = new Dictionary<string, string>();
    for (var i = 0; i < rest.Length; i += 2) options[rest[i]] = rest[i + 1];
    return options;
}

static async Task<int> RequestAsync(string[] rest)
{
    if (Options(rest) is not { } options || !options.TryGetValue("--profile", out var dir) ||
        !options.TryGetValue("--method", out var method) || !options.TryGetValue("--path", out var path))
    {
        Console.Error.WriteLine("--profile, --method va --path kerak.");
        return 64;
    }

    var profile = DeviceProfile.Load(dir) ?? throw new InvalidOperationException("Profil yo'q.");
    var clock = new DeviceClock();
    using var hub = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs));
    var body = options.TryGetValue("--body", out var text) ? Encoding.UTF8.GetBytes(text) : null;
    try
    {
        var (status, bytes) = await hub.SendRawAsync(new HttpMethod(method), path, body, HubCall.Default, CancellationToken.None);
        Console.WriteLine(new JsonObject { ["http"] = status, ["body"] = Parse(bytes) }.ToJsonString());
        return 0;
    }
    catch (HubException e) when (e.Kind == HubErrorKind.Http)
    {
        var error = new JsonObject { ["code"] = e.Code, ["reason"] = e.Reason };
        Console.WriteLine(new JsonObject { ["http"] = e.Status, ["body"] = new JsonObject { ["error"] = error } }.ToJsonString());
        return 0;
    }
    catch (HubException e)
    {
        Console.WriteLine(new JsonObject { ["http"] = 0, ["error"] = e.Kind.ToString().ToLowerInvariant() }.ToJsonString());
        return 2;
    }
}

static JsonNode? Parse(byte[] bytes)
{
    if (bytes.Length == 0) return null;
    try { return JsonNode.Parse(bytes); }
    catch (JsonException) { return JsonValue.Create(Encoding.UTF8.GetString(bytes)); }
}

static ThumbnailSocketFactory Logged(ThumbnailSocketFactory inner, Action<JsonObject> write) => () => new LoggedSocket(inner(), write);

static async Task<int> RunAsync(string[] rest)
{
    if (Options(rest) is not { } options || !options.TryGetValue("--profile", out var profileDir) || !options.TryGetValue("--state", out var stateDir))
    {
        Console.Error.WriteLine("--profile va --state kerak.");
        return 64;
    }
    int Number(string name, int fallback) => options.TryGetValue(name, out var v) ? int.Parse(v) : fallback;

    var profile = DeviceProfile.Load(profileDir) ?? throw new InvalidOperationException("Profil yo'q.");
    Directory.CreateDirectory(stateDir);
    var clock = new DeviceClock();
    var signer = new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs);
    using var hub = new HubClient(profile.HubOrigin, profile.CaPem, signer);
    using var ui = new HostUi();
    var overlay = new OverlayLease(clock, Path.Combine(stateDir, "overlay.json"), _ => { });
    var processor = new CommandProcessor(hub, new OutcomeStore(Path.Combine(stateDir, "outcomes.json")), overlay, ui, null, signer.HubTimeMs);
    // Sinov xosti Windows qurilmasi deb hisobot beradi (haqiqiy hub shunday kutadi); qolgan faktlar sinovga bog'liq emas.
    var facts = new PlatformFacts(PlatformKind.Windows, "x64");
    var thumbnails = options.ContainsKey("--thumbnails") ? new ThumbnailUploader(Logged(ThumbnailSockets.ForHub(hub), ui.Write), new SyntheticFrames()) : null;
    Recorder? recorder = null;
    SpoolUploader? uploads = null;
    RecordingMaintenance? maintenance = null;
    if (options.TryGetValue("--recording-dir", out var recordingDir))
    {
        var spool = new RecordingSpool(Path.Combine(recordingDir, "spool"), Path.Combine(recordingDir, "archive"), Path.Combine(recordingDir, "upload-tmp"));
        if (options.ContainsKey("--recording")) recorder = new Recorder(new SyntheticRecordingSink(spool, ui.Write, Number("--recording-segment-ms", 1500)));
        uploads = new SpoolUploader(spool, new HubRecordingUploader(hub), RecordingLimits.SpoolMaxBytes, new SpoolUploaderOptions
        {
            BackoffMin = TimeSpan.FromMilliseconds(200),
            BackoffMax = TimeSpan.FromSeconds(1),
            Poll = TimeSpan.FromMilliseconds(300),
            Log = message => Console.Error.WriteLine(message),
        });
        maintenance = new RecordingMaintenance(spool,
            () => options.TryGetValue("--legacy-users", out var users) ? RecordingRetention.FindLegacy(users, options.GetValueOrDefault("--legacy-root", "")) : new LegacyDirs([], []),
            log: message => Console.Error.WriteLine(message));
        // Ishga tushganda bir marta (sinov muddati o'tgan fayl o'chishini kutadi); keyin soatiga.
        maintenance.RunOnce();
        maintenance.Start();
    }
    var show = options.ContainsKey("--show") ? new ShowController(new HubShowApi(hub), new HostShow(ui), profile.HubOrigin, () => overlay.View.Locked, () => clock.MonotonicMs) : null;
    var agent = new Agent(new AgentDeps(hub, processor, overlay, ui, _ => Task.FromResult(facts)) { Clock = clock, Thumbnails = thumbnails, Recorder = recorder, RecordingUpload = uploads, HubTime = signer.HubTimeMs, Show = show }, new AgentOptions
    {
        Heartbeat = TimeSpan.FromMilliseconds(Number("--heartbeat-ms", 10_000)),
        PollWaitSeconds = Number("--poll-wait", 25),
        CapabilityCheck = TimeSpan.FromMilliseconds(Number("--capability-ms", 30_000)),
    });

    var quit = new TaskCompletionSource();
    using var term = PosixSignalRegistration.Create(PosixSignal.SIGTERM, _ => quit.TrySetResult());
    using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, context =>
    {
        context.Cancel = true;
        quit.TrySetResult();
    });
    agent.Start();
    _ = Task.Run(async () =>
    {
        string? line;
        while ((line = await Console.In.ReadLineAsync()) != null)
        {
            switch (line.Split(' ', 2, StringSplitOptions.TrimEntries))
            {
                case ["rendered", var id] when Guid.TryParse(id, out var commandId): ui.Rendered(commandId); break;
                case ["help", "raise"]: _ = Guarded(agent.RaiseHelpAsync); break;
                case ["help", "withdraw"]: _ = Guarded(agent.WithdrawHelpAsync); break;
                case ["show", var rest] when show != null && rest.StartsWith("failed ", StringComparison.Ordinal) && Guid.TryParse(rest["failed ".Length..], out var failed): show.ViewerFailed(failed); break;
                case ["show", "gone"] when show != null: show.ViewerGone(); break;
                case ["quit"]: quit.TrySetResult(); return;
            }
        }
        quit.TrySetResult(); // stdin yopildi: sinov tugadi
    });
    await quit.Task;
    await agent.StopAsync();
    thumbnails?.Dispose();
    maintenance?.Dispose();
    return 0;

    static async Task Guarded(Func<Task> action)
    {
        try { await action(); }
        catch (HubException e) { Console.Error.WriteLine($"help: {e.Message}"); }
    }
}

// Oyna o'rniga stdout qatorlari: ruxsat tokeni chiqarilmaydi, faqat uning xonasi, `canPublish` va `hidden` (e2e tokenning aynan shu ko'rsatuvga
// va shu rolga berilganini tekshiradi).
internal sealed class HostShow(HostUi ui) : IShowChannel
{
    public bool Open(ShowGrant grant)
    {
        var video = Video(grant.Token);
        ui.Write(new JsonObject
        {
            ["type"] = "show", ["event"] = "open", ["showId"] = grant.ShowId.ToString(), ["role"] = grant.Role == NetSchool.Device.Ipc.ShowRole.Publish ? "publish" : "watch",
            ["room"] = video?["room"]?.GetValue<string>(), ["canPublish"] = video?["canPublish"]?.GetValue<bool>(), ["hidden"] = video?["hidden"]?.GetValue<bool>(),
            ["origin"] = grant.Origin, ["url"] = grant.Url,
        });
        return true;
    }

    public void Close(Guid showId) => ui.Write(new JsonObject { ["type"] = "show", ["event"] = "close", ["showId"] = showId.ToString() });

    public void Confirm(Guid showId) => ui.Write(new JsonObject { ["type"] = "show", ["event"] = "confirm", ["showId"] = showId.ToString() });

    // JWT yuklamasidagi `video` bo'limi (imzo hub/SFU tomonida tekshiriladi; bu yerda faqat ko'rsatish uchun).
    private static JsonNode? Video(string token)
    {
        try
        {
            var payload = token.Split('.')[1].Replace('-', '+').Replace('_', '/');
            payload = payload.PadRight(payload.Length + (4 - payload.Length % 4) % 4, '=');
            return JsonNode.Parse(Convert.FromBase64String(payload))?["video"];
        }
        catch (Exception e) when (e is FormatException or IndexOutOfRangeException or JsonException) { return null; }
    }
}

internal sealed class HostUi : IStudentUi, IDisposable
{
    private readonly Lock _out = new();
    private readonly ConcurrentDictionary<Guid, TaskCompletionSource<bool>> _pending = new();

    public Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct)
    {
        var rendered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[commandId] = rendered;
        ct.Register(() =>
        {
            _pending.TryRemove(commandId, out _);
            rendered.TrySetCanceled(ct);
        });
        Write(new JsonObject { ["type"] = "message", ["commandId"] = commandId.ToString(), ["text"] = text, ["ttlMs"] = (long)ttl.TotalMilliseconds });
        return rendered.Task;
    }

    // stdin'dagi `rendered <id>`: oyna chizildi.
    public void Rendered(Guid commandId)
    {
        if (_pending.TryRemove(commandId, out var rendered)) rendered.TrySetResult(true);
    }

    public void Publish(AgentStatus s) => Write(new JsonObject
    {
        ["type"] = "status",
        ["hub"] = s.Hub switch { HubState.Connecting => "connecting", HubState.Online => "online", HubState.Offline => "offline", HubState.TlsError => "tls_error", _ => "rejected" },
        ["lastSeenAt"] = s.LastSeenAt,
        ["lessonId"] = s.LessonId?.ToString(),
        ["overlay"] = new JsonObject { ["locked"] = s.Overlay.Locked, ["message"] = s.Overlay.Message, ["lessonId"] = s.Overlay.LessonId?.ToString() },
        ["overlayRemainingMs"] = s.OverlayRemainingMs,
        ["enforcement"] = s.Enforcement == Enforcement.Hard ? "hard" : "soft",
        ["help"] = s.Help == null ? null : new JsonObject { ["id"] = s.Help.Id.ToString(), ["raisedAt"] = s.Help.RaisedAt },
        ["thumbnails"] = s.Thumbnails,
        ["recording"] = s.Recording,
    });

    public void Notice(StudentNotice n) => Write(new JsonObject
    {
        ["type"] = "notice",
        ["kind"] = n.Kind == NoticeKind.DiskFull ? "diskFull" : "fileReceived",
        ["name"] = n.Name,
    });

    internal void Write(JsonObject line)
    {
        lock (_out)
        {
            Console.Out.WriteLine(line.ToJsonString());
            Console.Out.Flush();
        }
    }

    public void Dispose()
    {
        foreach (var rendered in _pending.Values) rendered.TrySetCanceled();
    }
}

// Ekransiz xostda ekran yo'q: kadr aniq belgi (`NSMARK`) bilan, e2e uni DB va audit'dan qidiradi.
internal sealed class SyntheticFrames : IFrameSource
{
    private long _n;

    public Task<byte[]?> CaptureAsync(int maxWidth, CancellationToken ct) =>
        Task.FromResult<byte[]?>([0xFF, 0xD8, 0xFF, 0xE0, .. Encoding.ASCII.GetBytes($"NSMARK-{Interlocked.Increment(ref _n)}-w{maxWidth}")]);
}

// Soket hayoti stdout'ga (connect/open/close kodi); kadr baytlari yozilmaydi.
internal sealed class LoggedSocket : IThumbnailSocket
{
    private readonly IThumbnailSocket _inner;
    private readonly Action<JsonObject> _write;

    public LoggedSocket(IThumbnailSocket inner, Action<JsonObject> write)
    {
        (_inner, _write) = (inner, write);
        Closed = inner.Closed.ContinueWith(t =>
        {
            write(new JsonObject { ["type"] = "thumbnail", ["event"] = "close", ["code"] = t.Result });
            return t.Result;
        }, TaskScheduler.Default);
    }

    public Task<int?> Closed { get; }

    public async Task ConnectAsync(CancellationToken ct)
    {
        _write(new JsonObject { ["type"] = "thumbnail", ["event"] = "connect" });
        await _inner.ConnectAsync(ct);
        _write(new JsonObject { ["type"] = "thumbnail", ["event"] = "open" });
    }

    public Task SendAsync(ReadOnlyMemory<byte> frame, CancellationToken ct) => _inner.SendAsync(frame, ct);

    public ValueTask DisposeAsync() => _inner.DisposeAsync();
}

// Ekransiz xostda ekran yo'q: yozuvchi `segment-ms` da bir marta sintetik MP4 bo'lagini spool'ga yozadi (baytlarda aniq belgi `NSMARK-REC`,
// e2e uni DB, audit va outbox'dan qidiradi). Bo'lak vaqti hubning ruxsat oynasi ichida: boshlanishi sink ishga tushgandan keyin,
// tugashi hozirgidan oldin.
internal sealed class SyntheticRecordingSink(RecordingSpool spool, Action<JsonObject> write, int segmentMs) : IRecordingSink
{
    private readonly Lock _gate = new();
    private Timer? _timer;
    private Guid _lesson;
    private long _begin;
    private int _n;

    public Task StartAsync(RecordingStart start, CancellationToken ct)
    {
        lock (_gate)
        {
            _lesson = start.LessonId;
            _begin = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            _timer = new Timer(_ => Flush(), null, segmentMs, segmentMs);
        }
        write(new JsonObject { ["type"] = "recording", ["event"] = "start", ["lessonId"] = start.LessonId.ToString(), ["leaseMs"] = start.LeaseMs });
        return Task.CompletedTask;
    }

    public void Renew(int leaseMs) { }

    public void OnFailed(Action<string> callback) { }

    public Task StopAsync()
    {
        lock (_gate)
        {
            _timer?.Dispose();
            _timer = null;
        }
        Flush();
        write(new JsonObject { ["type"] = "recording", ["event"] = "stop" });
        return Task.CompletedTask;
    }

    private void Flush()
    {
        lock (_gate)
        {
            if (_timer == null && _begin == 0) return;
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var duration = now - _begin - 20;
            if (duration < 1) return;
            byte[] bytes = [0, 0, 0, 24, .. "ftypisom"u8, 0, 0, 2, 0, .. "isomiso2"u8, .. Encoding.ASCII.GetBytes($"NSMARK-REC-{++_n}")];
            try { spool.Add(_lesson, _begin, duration, bytes); }
            catch (Exception e) when (e is InvalidDataException or IOException) { return; }
            write(new JsonObject { ["type"] = "recording", ["event"] = "segment", ["n"] = _n, ["size"] = bytes.Length });
            _begin = now;
            if (_timer == null) _begin = 0;
        }
    }
}
