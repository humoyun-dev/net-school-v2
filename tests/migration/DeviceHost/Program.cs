using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device;

// Ekransiz sinov agenti. stdout'da har qator bitta JSON.
//   request --profile <dir> --method <M> --path <p> [--body <json>]    bitta imzolangan so'rov
//   run --profile <dir> --state <dir> [--heartbeat-ms N] [--poll-wait S] [--capability-ms N]
//       [--thumbnails 1] [--recording-dir <dir> [--recording 1] [--recording-segment-ms N]] [--files-dir <dir>]
//       agent sikli. stdout: {"type":"status"|"message"|"notice"|"thumbnail"|"submit",...}. stdin (qator): `rendered <commandId>`,
//       `help raise`, `help withdraw`, `submit <lessonId> <fayl yo'li>`, `quit`. `--files-dir`: dars fayllari shu papkaga saqlanadi
//       (o'quvchining `Documents\NetSchool` o'rnida) va `submit` faylni xizmat navbatiga beradi (xost oyna o'rnini bosadi). `--thumbnails`: ekran o'rniga sintetik kadr (`NSMARK-<n>`) yuboradi;
//       `{"type":"thumbnail","event":"connect"|"open"|"close","code":N}` qatorlari soket hayotini ko'rsatadi (kadr baytlari hech qachon).
//       `--recording-dir`: yozuv spool'i, arxivi va yuklovchisi (haqiqiy `SpoolUploader` + `HubRecordingUploader`) va saqlash muddati tozalagichi;
//       `--recording 1`: ekran o'rniga sintetik MP4 bo'laklari (`NSMARK-REC-<n>`) yozuvchisi, hubning `recordingLease` ruxsati bilan.
//       `{"type":"recording","event":"start"|"segment"|"stop"}` qatorlari yozuvchi hayotini ko'rsatadi (bo'lak baytlari hech qachon).
//       `--show 1`: o'qituvchi ekrani va o'quvchi taqdimoti (`ShowController`); oyna o'rniga stdout:
//       `{"type":"show","event":"open"|"close"|"confirm","showId":...,"role":"watch"|"publish","room":<token xonasi>,"canPublish":bool,"origin":...,"url":...}`.
//       Token hech qachon chiqarilmaydi (faqat xona nomi va rol). stdin: `show failed <showId>` (UI muvaffaqiyatsizligi), `show gone` (UI uzildi).
//       Veb siyosati doim yoqilgan: kengaytmaga beriladigan push `{"type":"policy","push":{...}}` qatori bo'lib chiqadi, stdin
//       `extension <JSON>` esa kengaytmaning `applied` hisoboti (quvur o'rnida).
//   run --agents N --profile <root> --state <root> [--heartbeat-ms N] [--poll-wait S] [--capability-ms N]
//       bitta jarayonda N agent: profil va holat katalogi `<root>/<i>` (i = 0..N-1). Har qatorga `agent` (i) va `at` (unix ms) qo'shiladi,
//       har poll uchun `{"type":"poll","event":"begin"|"ok"|"fail"}` chiqadi (qayta ulanish yuk sinovi uzilishdan keyin heartbeat va muvaffaqiyatli poll'ni o'lchaydi).
//       Tarmoq hodisalari ulanmagan.
//       stdin: faqat `quit`. Miniatura va yozuv bu rejimda yo'q.
// `enroll --profile <dir> --helper <dir> [--machine-guid <guid>] <enroll argumentlari>`: xizmatning `enroll` buyrug'i (bir xil
// `EnrollCli`), Windows ACL'isiz; token `NETSCHOOL_ENROLL_TOKEN` yoki `--token-stdin`.
// `helper-policy <json>` va `lock-state <json>`: helper kalitidagi hub javobini xizmat parseridan o'tkazadi (maydon nomi mos
// kelmasa e2e shu yerda ko'radi).
if (args is ["enroll", "--profile", var enrollProfile, "--helper", var enrollHelper, .. var enrollArgs])
{
    string? guid = null;
    if (enrollArgs is ["--machine-guid", var value, .. var rest]) (guid, enrollArgs) = (value, rest);
    return await EnrollCli.RunAsync(enrollArgs, Environment.GetEnvironmentVariable("NETSCHOOL_ENROLL_TOKEN"), Console.In.ReadLine, () => guid,
        new EnrollmentStore(enrollProfile, enrollHelper, dir => Directory.CreateDirectory(dir)), Console.WriteLine, Console.Error.WriteLine);
}
if (args is ["helper-policy", var policyBody]) return HelperPolicyFields(policyBody);
if (args is ["lock-state", var lockBody]) return LockStateFields(lockBody);
if (args is ["request", .. var requestArgs]) return await RequestAsync(requestArgs);
if (args is ["run", .. var runArgs]) return await RunAsync(runArgs);
Console.Error.WriteLine("Ishlatilishi: request --profile <dir> --method <M> --path <p> [--body <json>] | run --profile <dir> --state <dir>");
return 64;

static int HelperPolicyFields(string body)
{
    var policy = NetSchool.Device.Helper.HelperPolicy.Parse(Encoding.UTF8.GetBytes(body));
    static JsonArray Strings(IEnumerable<string> values) => new([.. values.Select(v => (JsonNode?)JsonValue.Create(v))]);
    Console.WriteLine(new JsonObject
    {
        ["blocked"] = Strings(policy.Blocked), ["managed"] = policy.Browser.Managed, ["chrome"] = policy.ChromeId, ["edge"] = policy.EdgeId,
        ["lessonDropped"] = policy.LessonDropped,
        ["lesson"] = policy.Lesson is not { } l ? null : new JsonObject
        {
            ["id"] = l.LessonId, ["version"] = l.Version, ["mode"] = l.Mode, ["patterns"] = Strings(l.Patterns), ["leaseSeconds"] = l.LeaseSeconds,
        },
    }.ToJsonString());
    return 0;
}

static int LockStateFields(string body)
{
    var state = JsonSerializer.Deserialize(body, DeviceJson.Default.HelperLockState) ?? throw new InvalidDataException("bo'sh javob");
    Console.WriteLine(new JsonObject { ["lessonId"] = state.Lesson?.LessonId, ["version"] = state.Lesson?.Version, ["org"] = state.Baseline?.Org }.ToJsonString());
    return 0;
}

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
    var agentOptions = new AgentOptions
    {
        Heartbeat = TimeSpan.FromMilliseconds(Number("--heartbeat-ms", 10_000)),
        PollWaitSeconds = Number("--poll-wait", 25),
        CapabilityCheck = TimeSpan.FromMilliseconds(Number("--capability-ms", 30_000)),
    };
    var quit = new TaskCompletionSource();
    using var term = PosixSignalRegistration.Create(PosixSignal.SIGTERM, _ => quit.TrySetResult());
    using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, context =>
    {
        context.Cancel = true;
        quit.TrySetResult();
    });
    if (options.TryGetValue("--agents", out var count)) return await RunFleetAsync(int.Parse(count), profileDir, stateDir, agentOptions, quit);

    var profile = DeviceProfile.Load(profileDir) ?? throw new InvalidOperationException("Profil yo'q.");
    Directory.CreateDirectory(stateDir);
    var clock = new DeviceClock();
    var signer = new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs);
    using var hub = new HubClient(profile.HubOrigin, profile.CaPem, signer);
    using var ui = new HostUi();
    var overlay = new OverlayLease(clock, Path.Combine(stateDir, "overlay.json"), _ => { });
    LessonFiles? files = null;
    SubmissionQueue? submissions = null;
    if (options.TryGetValue("--files-dir", out var filesDir))
    {
        files = new LessonFiles(hub, Path.Combine(stateDir, "files"), new FolderSaver(filesDir));
        submissions = new SubmissionQueue(hub, Path.Combine(stateDir, "submissions"), result =>
        {
            // Oynasiz xost: chiqarilgan natija ko'rsatilgan hisoblanadi.
            ui.Notice(new StudentNotice(result.Kind, result.Name));
            if (result.Id is { } id) submissions!.Delivered(result.Owner, id);
        }, new SubmissionQueueOptions
        {
            BackoffMin = TimeSpan.FromMilliseconds(200),
            BackoffMax = TimeSpan.FromSeconds(1),
            Log = message => Console.Error.WriteLine(message),
        });
    }
    var processor = new CommandProcessor(hub, new OutcomeStore(Path.Combine(stateDir, "outcomes.json")), overlay, ui, files, signer.HubTimeMs);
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
        uploads = new SpoolUploader(spool, new HubRecordingUploader(hub), () => RecordingLimits.SpoolMinBytes, new SpoolUploaderOptions
        {
            BackoffMin = TimeSpan.FromMilliseconds(200),
            BackoffMax = TimeSpan.FromSeconds(1),
            Poll = TimeSpan.FromMilliseconds(300),
            Log = message => Console.Error.WriteLine(message),
        });
        maintenance = new RecordingMaintenance(spool, log: message => Console.Error.WriteLine(message));
        // Ishga tushganda bir marta (sinov muddati o'tgan fayl o'chishini kutadi); keyin soatiga.
        maintenance.RunOnce();
        maintenance.Start();
    }
    using var network = new SystemNetworkSignal();
    var policy = PolicySync.ForHub(hub, Path.Combine(stateDir, "policy-baseline.json"), clock, message => Console.Error.WriteLine(message));
    policy.Changed += () => ui.Write(new JsonObject { ["type"] = "policy", ["push"] = JsonNode.Parse(policy.Push()) });
    var show = options.ContainsKey("--show") ? new ShowController(new HubShowApi(hub), new HostShow(ui), profile.HubOrigin, () => overlay.View.Locked, () => clock.MonotonicMs) : null;
    var agent = new Agent(new AgentDeps(hub, processor, overlay, ui, _ => Task.FromResult(facts)) { Clock = clock, Thumbnails = thumbnails, Recorder = recorder, RecordingUpload = uploads, Submissions = submissions, Network = network, HubTime = signer.HubTimeMs, Policy = policy, Show = show }, agentOptions);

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
                case ["submit", var rest] when submissions != null && rest.Split(' ', 2) is [var lesson, var path] && Guid.TryParse(lesson, out var lessonId):
                    ui.Write(new JsonObject { ["type"] = "submit", ["ok"] = Submit(submissions, lessonId, path) });
                    break;
                case ["extension", var json]:
                    var report = ExtensionReport.Parse(Encoding.UTF8.GetBytes(json));
                    if (report != null) policy.OnReport(report);
                    ui.Write(new JsonObject { ["type"] = "extension", ["ok"] = report != null });
                    break;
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

    // Oyna o'rnida: faylni o'qib 1 MiB li bo'laklarda navbatga beradi.
    static bool Submit(SubmissionQueue queue, Guid lessonId, string path)
    {
        using var file = File.OpenRead(path);
        var chunk = new byte[SubmissionQueue.ChunkBytes];
        for (long offset = 0; offset < file.Length;)
        {
            var read = file.Read(chunk);
            if (!queue.Accept("device-host", 1, lessonId, Path.GetFileName(path), file.Length, offset, chunk.AsSpan(0, read))) return false;
            offset += read;
        }
        return file.Length > 0;
    }

    static async Task Guarded(Func<Task> action)
    {
        try { await action(); }
        catch (HubException e) { Console.Error.WriteLine($"help: {e.Message}"); }
    }
}

// N agent bitta jarayonda (yuk sinovi). Har agent o'z profili, holati va HubClient'i bilan; faqat heartbeat, poll va kvitansiya sikllari.
static async Task<int> RunFleetAsync(int count, string profileRoot, string stateRoot, AgentOptions agentOptions, TaskCompletionSource quit)
{
    var parts = new List<(Agent Agent, HubClient Hub, HostUi Ui)>();
    var facts = new PlatformFacts(PlatformKind.Windows, "x64");
    // Tarmoq hodisalari yo'q: yuk sinovi hub uzilishini o'lchaydi, mashina tarmog'idagi tasodifiy hodisalarni emas.
    for (var i = 0; i < count; i++)
    {
        var profile = DeviceProfile.Load(Path.Combine(profileRoot, i.ToString())) ?? throw new InvalidOperationException($"Profil yo'q: {i}");
        var state = Path.Combine(stateRoot, i.ToString());
        Directory.CreateDirectory(state);
        var clock = new DeviceClock();
        var signer = new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs);
        var hub = new HubClient(profile.HubOrigin, profile.CaPem, signer);
        var ui = new HostUi(i);
        var overlay = new OverlayLease(clock, Path.Combine(state, "overlay.json"), _ => { });
        var processor = new CommandProcessor(hub, new OutcomeStore(Path.Combine(state, "outcomes.json")), overlay, ui, null, signer.HubTimeMs);
        var source = new LoggedSource(new LongPollSource(hub, agentOptions.PollWaitSeconds), ui);
        parts.Add((new Agent(new AgentDeps(hub, processor, overlay, ui, _ => Task.FromResult(facts)) { Clock = clock, Source = source, HubTime = signer.HubTimeMs }, agentOptions), hub, ui));
    }
    foreach (var part in parts) part.Agent.Start();
    _ = Task.Run(async () =>
    {
        string? line;
        while ((line = await Console.In.ReadLineAsync()) != null)
            if (line.Trim() == "quit") break;
        quit.TrySetResult();
    });
    await quit.Task;
    await Task.WhenAll(parts.Select(p => p.Agent.StopAsync()));
    foreach (var part in parts)
    {
        part.Hub.Dispose();
        part.Ui.Dispose();
    }
    return 0;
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

// `--agents` rejimida har poll so'rovi oldidan `begin`, javobdan keyin `ok` (`began`: so'rov boshlangan vaqt, unix ms) yoki `fail` yozadi.
// Uzilishdan keyin poll tiklangani "muvaffaqiyatli poll" (`ok`) bilan o'lchanadi, boshlanishi bilan emas.
internal sealed class LoggedSource(ICommandSource inner, HostUi ui) : ICommandSource
{
    public async Task<IReadOnlyList<JsonElement>> NextAsync(CancellationToken ct)
    {
        var began = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        ui.Write(new JsonObject { ["type"] = "poll", ["event"] = "begin" });
        try
        {
            var batch = await inner.NextAsync(ct);
            ui.Write(new JsonObject { ["type"] = "poll", ["event"] = "ok", ["began"] = began });
            return batch;
        }
        catch (Exception)
        {
            ui.Write(new JsonObject { ["type"] = "poll", ["event"] = "fail", ["began"] = began });
            throw;
        }
    }
}

// `agent`: `--agents` rejimidagi tartib raqami; berilsa har qatorga `agent` va `at` (unix ms) qo'shiladi (yakka rejim chiqishi o'zgarmaydi).
internal sealed class HostUi(int? agent = null) : IStudentUi, IDisposable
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
        ["kind"] = n.Kind switch
        {
            NoticeKind.DiskFull => "diskFull",
            NoticeKind.Submitted => "submitted",
            NoticeKind.SubmitFailed => "submitFailed",
            NoticeKind.SubmitLessonEnded => "submitLessonEnded",
            _ => "fileReceived",
        },
        ["name"] = n.Name,
    });

    internal void Write(JsonObject line)
    {
        if (agent is { } index)
        {
            line["agent"] = index;
            line["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }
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

// Oyna o'rnida: UI ham aynan `FolderSave` bilan saqlaydi (`FileSaver`).
internal sealed class FolderSaver(string folder) : IFileSaver
{
    public bool Ready => true;

    public async Task<string> SaveAsync(string name, long size, string sha256, Stream content, CancellationToken ct)
    {
        using var save = FolderSave.Open(folder, name, size, sha256);
        if (save.Existing is { } existing) return existing;
        var chunk = new byte[SubmissionQueue.ChunkBytes];
        int read;
        while ((read = await content.ReadAsync(chunk, ct)) > 0) save.Write(chunk.AsSpan(0, read));
        return save.Commit();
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
    private Guid? _lesson;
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

    public void Renew(int leaseMs, long? hubClock) { }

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
