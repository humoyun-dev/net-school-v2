using System.Text.Json;
using NetSchool.Device.Helper;

namespace NetSchool.Device;

// Keshlanadigan bazaviy qatlam (`policy-baseline.json`). Dars qatlami ataylab yozilmaydi: rebootdan keyin tiklanmaydi.
public sealed record CachedBaseline
{
    public required long Org { get; init; }
    public required long Site { get; init; }
    public required string Hash { get; init; }
    public required string[] Blocked { get; init; }
}

// Companion `PolicySync`: heartbeat ishorasidan siyosatni qurilma kaliti bilan oladi, kengaytmaga beradigan holatni
// saqlaydi va kengaytma tasdig'idan receipt yuboradi. Uch oqim chaqiradi (heartbeat, overlay tick, quvur): holat
// `_gate` ostida, `Changed` va tarmoq chaqiruvlari qulfdan tashqarida.
public sealed class PolicySync
{
    public const long ExtensionFreshMs = 60_000, ReceiptRefreshMs = 60_000;
    private const long ReceiptRetryMs = 5_000;

    private readonly Func<CancellationToken, Task<byte[]>> _fetch;
    private readonly Func<byte[], CancellationToken, Task> _send;
    private readonly string _cachePath;
    private readonly IClock _clock;
    private readonly Action<string>? _log;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, (ExtensionReport Report, long At)> _reports = [];
    private readonly Dictionary<string, (string Body, long At)> _sent = [];
    private CachedBaseline? _baseline;
    private WebLesson? _lesson;
    private long _expiresAt, _retryAt;
    private Task _sending = Task.CompletedTask;
    private Task _hinting = Task.CompletedTask;
    private string? _hintError;

    public event Action? Changed;

    public PolicySync(Func<CancellationToken, Task<byte[]>> fetch, Func<byte[], CancellationToken, Task> send, string cachePath, IClock clock, Action<string>? log = null)
    {
        (_fetch, _send, _cachePath, _clock, _log) = (fetch, send, cachePath, clock, log);
        try
        {
            if (JsonFile.Read(cachePath, DeviceJson.Default.CachedBaseline) is { } cached && HelperPolicy.ContentHash().IsMatch(cached.Hash)) _baseline = cached;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { log?.Invoke($"veb siyosati keshi o'qilmadi: {e.Message}"); }
    }

    // `GET /device/policy` va `PUT /device/policy/receipt` (qurilma kaliti).
    public static PolicySync ForHub(HubClient hub, string cachePath, IClock clock, Action<string>? log = null) => new(
        async ct => (await hub.SendRawAsync(HttpMethod.Get, "/api/v1/device/policy", null, HubCall.Default, ct)).Body,
        (body, ct) => hub.SendRawAsync(HttpMethod.Put, "/api/v1/device/policy/receipt", body, HubCall.Default, ct),
        cachePath, clock, log);

    // Versiya o'zgarsa to'liq siyosat olinadi; bir xil bo'lsa dars lease'i yangilanadi. Xato chaqiruvchiga:
    // keshdagisi qoladi, keyingi ishora qayta uriniladi.
    public async Task OnHintAsync(PolicyHint? hint, CancellationToken ct = default)
    {
        if (hint == null) return;
        bool fetch, emit = false;
        lock (_gate)
        {
            var baselineChanged = _baseline == null || _baseline.Org != hint.Baseline.Org || _baseline.Site != hint.Baseline.Site;
            var lessonChanged = hint.Lesson != null && (_lesson?.LessonId != hint.Lesson.LessonId || _lesson.Version != hint.Lesson.Version);
            if (hint.Lesson == null && _lesson != null) (_lesson, emit) = (null, true);
            fetch = baselineChanged || lessonChanged;
            // Yangilangan lease kengaytmaga ham yetadi: u o'z muddatini faqat push'dan oladi.
            if (!fetch && _lesson != null) (_expiresAt, emit) = (_clock.MonotonicMs + _lesson.LeaseSeconds * 1000, true);
        }
        if (emit) Changed?.Invoke();
        if (!fetch) return;
        var (baseline, lesson) = Parse(await _fetch(ct));
        lock (_gate)
        {
            (_baseline, _lesson) = (baseline, lesson);
            if (lesson != null) _expiresAt = _clock.MonotonicMs + lesson.LeaseSeconds * 1000;
        }
        try { JsonFile.Write(_cachePath, baseline, DeviceJson.Default.CachedBaseline); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { _log?.Invoke($"veb siyosati keshlanmadi: {e.Message}"); }
        Changed?.Invoke();
    }

    private static (CachedBaseline, WebLesson?) Parse(byte[] raw)
    {
        try
        {
            using var json = JsonDocument.Parse(raw);
            var baseline = json.RootElement.GetProperty("baseline");
            var revision = baseline.GetProperty("revision");
            var parsed = new CachedBaseline
            {
                Org = revision.GetProperty("org").GetInt64(),
                Site = revision.GetProperty("site").GetInt64(),
                Hash = baseline.GetProperty("hash").GetString() ?? "",
                Blocked = [.. WebRules.Blocked(baseline.GetProperty("document"))],
            };
            if (parsed.Org < 0 || parsed.Site < 0 || !HelperPolicy.ContentHash().IsMatch(parsed.Hash))
                throw new InvalidDataException("siyosat javobida revision yoki hash yaroqsiz");
            var lesson = json.RootElement.GetProperty("lesson");
            if (lesson.ValueKind == JsonValueKind.Null) return (parsed, null);
            return (parsed, WebRules.Lesson(lesson) ?? throw new InvalidDataException("siyosat javobida dars qatlami yaroqsiz"));
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new InvalidDataException("siyosat javobi yaroqsiz", e);
        }
    }

    // Heartbeat sikli uchun: kutilmaydi va xato tashqariga chiqmaydi (hub holatiga ta'sir qilmaydi); bir vaqtda bittadan.
    public void Hint(PolicyHint? hint, CancellationToken ct)
    {
        if (!_hinting.IsCompleted) return;
        _hinting = Run();
        async Task Run()
        {
            try
            {
                await OnHintAsync(hint, ct);
                _hintError = null;
            }
            catch (Exception e)
            {
                if (e.Message != _hintError && !ct.IsCancellationRequested) _log?.Invoke($"veb siyosati olinmadi: {e.Message}");
                _hintError = e.Message;
            }
        }
    }

    public void OnReport(ExtensionReport report)
    {
        lock (_gate) _reports[report.Browser] = (report, _clock.MonotonicMs);
    }

    public WebFilterFact WebFilter
    {
        get { lock (_gate) return Fresh().Count > 0 ? WebFilterFact.Available : WebFilterFact.RequiresSetup; }
    }

    private List<ExtensionReport> Fresh()
    {
        var now = _clock.MonotonicMs;
        return [.. _reports.Values.Where(r => now - r.At <= ExtensionFreshMs).Select(r => r.Report)];
    }

    // Har soniya (overlay tick): lease muddati va receipt'lar. Tarmoq kutilmaydi: yuborish fonda, bittadan.
    public Task Tick(CancellationToken ct = default)
    {
        var expired = false;
        lock (_gate)
            if (_lesson != null && _clock.MonotonicMs >= _expiresAt) (_lesson, expired) = (null, true);
        if (expired) Changed?.Invoke();
        lock (_gate)
        {
            var now = _clock.MonotonicMs;
            if (!_sending.IsCompleted || now < _retryAt) return _sending;
            var due = Receipts().Where(r => !_sent.TryGetValue(r.Layer, out var last) || last.Body != r.Body || now - last.At >= ReceiptRefreshMs).ToList();
            return due.Count == 0 ? Task.CompletedTask : _sending = SendAsync(due, ct);
        }
    }

    private async Task SendAsync(List<(string Layer, string Body)> receipts, CancellationToken ct)
    {
        await Task.Yield();
        try
        {
            foreach (var (layer, body) in receipts)
            {
                await _send(System.Text.Encoding.UTF8.GetBytes(body), ct);
                lock (_gate) _sent[layer] = (body, _clock.MonotonicMs);
            }
        }
        catch (Exception e)
        {
            lock (_gate) _retryAt = _clock.MonotonicMs + ReceiptRetryMs;
            _log?.Invoke($"veb siyosati receipt'i yuborilmadi: {e.Message}");
        }
    }

    // Qoida: tirik kengaytma yo'q -> failed/extension_missing; HAR tirik brauzer joriy hash'ni tasdiqlagan -> applied;
    // aks holda null (kutiladi: eski qoidada qolgan brauzer orqali siyosat chetlab o'tilardi).
    private RuleResult? Rule(string hash, Func<ExtensionReport, string?> confirmed)
    {
        var fresh = Fresh();
        if (fresh.Count == 0) return new("failed", "extension_missing");
        return fresh.All(r => confirmed(r) == hash) ? RuleResult.Applied : null;
    }

    // `policyReceiptSchema`; `_gate` ostida chaqiriladi.
    private List<(string Layer, string Body)> Receipts()
    {
        var receipts = new List<(string, string)>();
        if (_baseline is { } b)
        {
            var rule = b.Blocked.Length > 0 ? Rule(b.Hash, r => r.BaselineHash) : null;
            if (b.Blocked.Length == 0 || rule != null)
                receipts.Add(("baseline", Body("baseline", b.Hash, "web.blocked", rule, json =>
                {
                    json.WriteStartObject("revision");
                    json.WriteNumber("org", b.Org);
                    json.WriteNumber("site", b.Site);
                    json.WriteEndObject();
                })));
        }
        if (_lesson is { } l)
        {
            var rule = l.Mode != "off" ? Rule(l.Hash, r => r.LessonHash) : null;
            if (l.Mode == "off" || rule != null)
                receipts.Add(("lesson", Body("lesson", l.Hash, "web.lesson", rule, json =>
                {
                    json.WriteString("lessonId", l.LessonId);
                    json.WriteNumber("version", l.Version);
                })));
        }
        return receipts;
    }

    private static string Body(string layer, string hash, string key, RuleResult? rule, Action<Utf8JsonWriter> identity) => Json(json =>
    {
        json.WriteString("layer", layer);
        identity(json);
        json.WriteString("hash", hash);
        json.WriteStartObject("rules");
        if (rule != null)
        {
            json.WriteStartObject(key);
            json.WriteString("state", rule.State);
            if (rule.Code != null) json.WriteString("code", rule.Code);
            json.WriteEndObject();
        }
        json.WriteEndObject();
    });

    private static string Json(Action<Utf8JsonWriter> fields)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            fields(json);
            json.WriteEndObject();
        }
        return System.Text.Encoding.UTF8.GetString(buffer.ToArray());
    }

    // Kengaytmaga push (bitta qator, oxirida `\n`): `{type:'policy', baseline, lesson}`.
    public byte[] Push()
    {
        lock (_gate)
            return System.Text.Encoding.UTF8.GetBytes(Json(json =>
            {
                json.WriteString("type", "policy");
                if (_baseline is not { } b) json.WriteNull("baseline");
                else
                {
                    json.WriteStartObject("baseline");
                    json.WriteStartObject("revision");
                    json.WriteNumber("org", b.Org);
                    json.WriteNumber("site", b.Site);
                    json.WriteEndObject();
                    json.WriteString("hash", b.Hash);
                    Strings(json, "blocked", b.Blocked);
                    json.WriteEndObject();
                }
                if (_lesson is not { } l) json.WriteNull("lesson");
                else
                {
                    json.WriteStartObject("lesson");
                    json.WriteString("lessonId", l.LessonId);
                    json.WriteNumber("version", l.Version);
                    json.WriteString("hash", l.Hash);
                    json.WriteStartObject("web");
                    json.WriteString("mode", l.Mode);
                    Strings(json, "patterns", l.Patterns);
                    json.WriteEndObject();
                    json.WriteNumber("expiresInMs", Math.Max(0, _expiresAt - _clock.MonotonicMs));
                    json.WriteEndObject();
                }
            }) + "\n");

        static void Strings(Utf8JsonWriter json, string name, IEnumerable<string> values)
        {
            json.WriteStartArray(name);
            foreach (var value in values) json.WriteStringValue(value);
            json.WriteEndArray();
        }
    }
}
