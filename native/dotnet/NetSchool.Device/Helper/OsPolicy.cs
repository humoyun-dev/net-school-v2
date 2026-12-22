using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Device.Helper;

// Siyosat so'rovlari (`/api/v1/device/helper/policy` va `…/receipt`). 2xx bo'lmasa istisno.
public interface IPolicyHub
{
    Task<byte[]> PolicyAsync();
    Task ReceiptAsync(byte[] body);
}

// Dastur taqiqini vaqtincha olib turish lease'i.
public sealed record Suspension(string Id, long RemainingSeconds);

public sealed record BrowserRules(bool Managed, string Incognito, string DevTools);

// `helperPolicySchema` (Go `hub.ParseBaselinePolicy`).
public sealed partial record HelperPolicy(BaselineRevision Revision, string Hash, OsRules Os, WallpaperImage? Image, Suspension? Suspension, int DroppedApps)
{
    public IReadOnlyList<string> Blocked { get; init; } = [];
    public BrowserRules Browser { get; init; } = new(false, "allowed", "allowed");
    // Do'kon ID'lari; null: hali chiqarilmagan.
    public string? ChromeId { get; init; }
    public string? EdgeId { get; init; }
    // Faol dars qatlami. Keshdan ham o'qiladi: restartdan keyin qo'llamaslik agentning ishi (lease hub bilan tasdiqlanadi).
    public WebLesson? Lesson { get; init; }
    // Dars yaroqsiz bo'lgani uchun tashlandi (bazaviy siyosat saqlanadi).
    public bool LessonDropped { get; init; }

    [GeneratedRegex(@"\A[0-9a-f]{64}\z")]
    internal static partial Regex ContentHash();

    [GeneratedRegex(@"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z")]
    private static partial Regex Uuid();

    // Kengaytma ID'si registrga yoziladi: qat'iy format.
    [GeneratedRegex(@"\A[a-p]{32}\z")]
    private static partial Regex ExtensionId();

    // 12 soat.
    private const long MaxSuspensionSeconds = 43_200;

    // Hub javobi yoki keshdagi nusxasi. `document.os` yo'q javob yaroqsiz: u hamma cheklovni "o'chirilgan" deb ochib yubormasin.
    public static HelperPolicy Parse(byte[] raw)
    {
        try
        {
            using var json = JsonDocument.Parse(raw);
            var root = json.RootElement;
            var baseline = root.GetProperty("baseline");
            var revision = baseline.GetProperty("revision");
            var parsed = new BaselineRevision(revision.GetProperty("org").GetInt64(), revision.GetProperty("site").GetInt64());
            var hash = baseline.GetProperty("hash").GetString() ?? "";
            if (parsed.Org < 0 || parsed.Site < 0 || !ContentHash().IsMatch(hash)) throw new InvalidDataException("siyosat javobida revision yoki hash yaroqsiz");

            var document = baseline.GetProperty("document");
            var os = document.GetProperty("os");
            if (os.ValueKind != JsonValueKind.Object) throw new InvalidDataException("siyosat javobida os bo'limi yaroqsiz");
            bool Flag(string name) => os.TryGetProperty(name, out var value) && value.GetBoolean();
            var apps = os.TryGetProperty("allowedApps", out var list) && list.ValueKind != JsonValueKind.Null
                ? list.EnumerateArray().Select(a => new AllowedApp(Text(a, "name"), Text(a, "publisher"), Text(a, "product"))).ToList()
                : [];
            var allowed = AppLockerRules.Filter(apps);
            var rules = new OsRules(Flag("standardUser"), Flag("blockAppInstall"), Flag("lockWallpaper"), allowed);

            Suspension? suspension = null;
            if (root.TryGetProperty("appBlockSuspension", out var s) && s.ValueKind != JsonValueKind.Null)
            {
                suspension = new Suspension(Text(s, "id"), s.GetProperty("remainingSeconds").GetInt64());
                if (!Uuid().IsMatch(suspension.Id) || suspension.RemainingSeconds is < 1 or > MaxSuspensionSeconds)
                    throw new InvalidDataException("siyosat javobida dastur taqiqi istisnosi yaroqsiz");
            }
            var image = os.TryGetProperty("wallpaperImage", out var i) ? WallpaperImage.Parse(i) : null;

            // `web` va `browser` yo'q javob yaroqsiz: u brauzer cheklovlarini "o'chirilgan" deb ochib yubormasin.
            var browser = document.GetProperty("browser");
            var section = new BrowserRules(browser.GetProperty("managed").GetBoolean(), Text(browser, "incognito"), Text(browser, "devTools"));
            if (section.Incognito is not ("allowed" or "disabled") || section.DevTools is not ("allowed" or "disabled"))
                throw new InvalidDataException("siyosat javobida browser qiymati yaroqsiz");
            string? Id(string name)
            {
                var value = root.GetProperty("extensions").GetProperty(name).GetString();
                return value == null || ExtensionId().IsMatch(value) ? value : throw new InvalidDataException("siyosat javobida extension ID yaroqsiz");
            }
            var lesson = root.TryGetProperty("lesson", out var l) && l.ValueKind != JsonValueKind.Null ? l : (JsonElement?)null;
            var web = lesson is { } element ? WebRules.Lesson(element) : null;
            return new HelperPolicy(parsed, hash, rules, image, suspension, apps.Count - allowed.Count)
            {
                Blocked = WebRules.Blocked(document),
                Browser = section,
                ChromeId = Id("chrome"),
                EdgeId = Id("edge"),
                Lesson = web,
                LessonDropped = lesson != null && web == null,
            };
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new InvalidDataException("siyosat javobi yaroqsiz", e);
        }
    }

    private static string Text(JsonElement item, string name) => item.TryGetProperty(name, out var value) ? value.GetString() ?? "" : "";
}

// Go `service.PolicyAgent`: siyosatni o'z kaliti bilan oladi, keshlaydi (oflayn ham amalda), `os.*` qoidalarini va brauzer
// siyosatini (bazaviy + lease'i tugamagan dars) qo'llaydi, 60 s da drift'ni tuzatadi va natijani hubga yuboradi. Bitta
// oqim (xizmat sikli): hub so'rovi, konsol foydalanuvchisi tekshiruvi (DC'ni kutishi mumkin) va AppLocker (PowerShell)
// kutilmaydi; brauzer qoidalari ularni ham kutmaydi.
public sealed class OsPolicyAgent(IPolicyHub hub, OsEngine engine, Func<uint, ConsoleUser> console, string cachePath, IClock clock, Action<string>? log = null,
    AsyncAppBlock? appBlock = null, CancellationTokenSource? stop = null, BrowserPolicy? browser = null)
{
    private const long DriftMs = 60_000, RefreshMs = 300_000, RetryMs = 30_000, ReceiptMs = 300_000, ReceiptRetryMs = 5_000;

    private HelperPolicy? _current;
    private bool _loaded, _needFetch, _osVerified, _osSuspended, _cacheUnread;
    private long _retryAt, _refreshAt, _nextApply, _fetchStarted, _suspendUntil, _reportRetryAt, _nextReport;
    private Task<byte[]>? _fetch;
    // Faqat hub bergan istisno ID'si ("" — yo'q). Muddati o'tgani saqlanadi: eski ishora uni qayta olib tiriltirmaydi.
    private string _suspension = "";
    private Dictionary<string, RuleResult> _rules = [];
    private string _osHash = "", _osSid = "", _sentKey = "", _sendingKey = "";
    private List<string> _repaired = [], _sendingRepaired = [];
    private Task? _report;
    private Task<ConsoleUser>? _check;
    private (uint Id, string UserSid) _checkFor;
    // Dars qatlami faqat jonli javobdan va monoton lease davomida. `_legacy`: ishga tushganda diskda bo'lgan kesh (Go
    // helper qoldig'ini aniqlash uchun).
    private WebLesson? _lesson;
    private HelperPolicy? _legacy;
    private LessonRevision? _hinted, _badLesson;
    private long _lessonUntil, _nextBrowser, _lessonRetryAt, _nextLessonReport;
    private string _browserKey = "", _lessonKey = "", _lessonSentKey = "";
    private Task? _lessonReport;
    private (uint Id, string UserSid)? _session;

    // Siyosat hali olinmagan bo'lsa null: UI oxirgi holatini saqlaydi.
    public WallpaperState? Wallpaper => _current is { } p ? new WallpaperState(p.Os.LockWallpaper, p.Image) : null;

    // Lock-state ishorasi: revision farq qilsa yoki istisno yangi bo'lsa to'liq siyosat olinadi; istisno yo'q bo'lsa u darhol
    // bekor. Dars: bir xil bo'lsa lease uzayadi, yo'q bo'lsa darhol olib tashlanadi, boshqasi bo'lsa siyosat olinadi.
    public void Hint(BaselineRevision? revision, string? suspension, LessonRevision? lesson = null)
    {
        if (suspension == null) _suspension = "";
        _hinted = lesson;
        var same = lesson != null && _lesson != null && _lesson.LessonId == lesson.LessonId && _lesson.Version == lesson.Version;
        if (lesson == null) DropLesson();
        else if (same) _lessonUntil = clock.UptimeMs + _lesson!.LeaseSeconds * 1000;
        // So'rov yo'lda bo'lsa keyingi ishora (5 s) yangi javob bilan solishtiradi.
        if (_fetch != null) return;
        if (suspension != null && suspension != _suspension) _needFetch = true;
        if (revision != null && _current?.Revision != revision) _needFetch = true;
        if (lesson != null && !same && lesson != _badLesson) _needFetch = true;
    }

    private void DropLesson()
    {
        if (_lesson == null) return;
        (_lesson, _nextBrowser) = (null, 0);
    }

    public void Step((uint Id, string UserSid)? session)
    {
        var now = clock.UptimeMs;
        _session = session;
        appBlock?.Pump();
        if (!_loaded || _cacheUnread) LoadCache();
        Fetched(now);
        if (_fetch == null && now >= _retryAt && (_needFetch || now >= _refreshAt))
        {
            (_needFetch, _fetchStarted) = (false, now);
            _fetch = hub.PolicyAsync();
            Fetched(now);
        }
        Reported(now);
        if (_current == null) return;
        if (_lesson != null && now >= _lessonUntil) DropLesson();
        ApplyBrowser(now);
        ReportLesson(now);
        var sid = session?.UserSid ?? "";
        var suspended = _suspension.Length > 0 && now < _suspendUntil;
        // Konsol foydalanuvchisi almashdi yoki istisno boshlandi/tugadi: natija eskirgan, drift oralig'i kutilmaydi.
        if (sid != _osSid || suspended != _osSuspended) _nextApply = now;
        if (now >= _nextApply) Apply(now, session, sid, suspended);
        // Qo'llash navbati keldi-yu tekshiruv hali fonda: eski yoki boshqa foydalanuvchining natijasi yuborilmaydi.
        if (now >= _nextApply) return;
        Report(now);
    }

    // Xizmat to'xtayapti: hech narsa qaytarilmaydi (Go kabi taqiq va oboi qulfi to'xtash va qayta yuklashda ham qoladi);
    // faqat davom etayotgan PowerShell o'ldiriladi va kutiladi (jurnal avval yozilgan).
    public void Stop()
    {
        stop?.Cancel();
        appBlock?.Completion.Wait(TimeSpan.FromSeconds(10));
    }

    // O'qilmagan kesh har qadamda qayta o'qiladi (xato bir marta log qilinadi).
    private void LoadCache()
    {
        try
        {
            // Bo'sh fayl (Go fsync'siz yozadi: elektr uzilishi qoldirishi mumkin) Go'dagidek yo'q deb olinadi.
            if (HelperFiles.Read(cachePath) is { Length: > 0 } raw)
            {
                _legacy = HelperPolicy.Parse(raw);
                _current ??= _legacy with { Lesson = null };
            }
            _cacheUnread = false;
        }
        catch (Exception e)
        {
            if (!_cacheUnread) log?.Invoke($"siyosat keshi o'qilmadi: {e.Message}");
            _cacheUnread = true;
        }
        // Birinchi so'rovdan (kesh yozilishidan) oldin; yiqilsa `ApplyBrowser` qayta urinadi.
        if (!_cacheUnread) TakeOverBrowser();
        if (!_loaded && _current == null) _needFetch = true;
        _loaded = true;
    }

    private void Fetched(long now)
    {
        if (_fetch is not { IsCompleted: true } task) return;
        _fetch = null;
        HelperPolicy policy;
        byte[] raw;
        try
        {
            raw = task.GetAwaiter().GetResult();
            policy = HelperPolicy.Parse(raw);
        }
        catch (Exception e)
        {
            (_retryAt, _needFetch) = (now + RetryMs, true);
            log?.Invoke($"bazaviy siyosat olinmadi: {e.Message}");
            return;
        }
        _refreshAt = now + RefreshMs;
        // Istisno faqat jonli javobdan va so'rov boshlangan paytdan sanaladi: keshdagisi restartdan keyin tiklanmaydi.
        _suspension = policy.Suspension?.Id ?? "";
        if (policy.Suspension is { } s) _suspendUntil = _fetchStarted + s.RemainingSeconds * 1000;
        // Brauzer jurnali yaratilguncha kesh ustiga yozilmaydi: Go yozuvlari undan aniqlanadi.
        if (browser is not { Pending: true })
            try { HelperFiles.Write(cachePath, raw); }
            catch (Exception e) { log?.Invoke($"bazaviy siyosat keshlanmadi: {e.Message}"); }
        // Dars faqat jonli javobdan, so'rov boshlangan paytdan sanaladi.
        if (_lesson?.Hash != policy.Lesson?.Hash || _lesson?.Version != policy.Lesson?.Version || _lesson?.LessonId != policy.Lesson?.LessonId) _nextBrowser = 0;
        _lesson = policy.Lesson;
        if (_lesson != null) _lessonUntil = _fetchStarted + _lesson.LeaseSeconds * 1000;
        _badLesson = policy.LessonDropped ? _hinted : null;
        if (policy.LessonDropped) log?.Invoke("hub bergan dars qatlami yaroqsiz va tashlandi (bazaviy siyosat qo'llanadi)");
        if (_current?.Hash != policy.Hash || _current.Revision != policy.Revision) _nextBrowser = 0;
        if (_current?.Hash != policy.Hash || _current.Revision != policy.Revision)
        {
            _nextApply = now;
            if (policy.DroppedApps > 0) log?.Invoke($"ruxsat etilgan dasturlardan {policy.DroppedApps} tasi yaroqsiz va tashlandi");
        }
        _current = policy;
    }

    private void Apply(long now, (uint Id, string UserSid)? session, string sid, bool suspended)
    {
        var os = _current!.Os;
        (Dictionary<string, RuleResult> Rules, List<string> Repaired) result;
        var verified = true;
        if (session is not { } s)
        {
            _check = null;
            result = engine.Apply(os, null, suspended);
            if (engine.Pending) return;
        }
        else
        {
            if (_check == null || _checkFor != s)
            {
                engine.ClearPending();
                _checkFor = s;
                _check = Task.Run(() => console(s.Id));
            }
            if (!_check.IsCompleted) return;
            if (_check.IsCompletedSuccessfully) result = engine.Apply(os, _check.Result, suspended);
            else
            {
                log?.Invoke($"konsol foydalanuvchisi aniqlanmadi: {_check.Exception?.InnerException?.Message}");
                result = engine.DetectFailed(s.UserSid, os, suspended);
                verified = false;
            }
            // Dastur taqiqi natijasi hali tekshirilmoqda: konsol natijasi saqlanadi, keyingi Step'da qayta.
            if (engine.Pending) return;
            _check = null;
        }
        _nextApply = now + DriftMs;
        // Yangi siyosat yoki foydalanuvchidagi birinchi yozuv drift emas, aniqlash xatolaridan keyingisi ham.
        var same = _osHash == _current.Hash && _osSid == sid;
        if (same && (_osVerified || !verified) && result.Repaired.Count > 0)
        {
            _repaired = [.. _repaired.Union(result.Repaired)];
            log?.Invoke($"siyosat drift'i tuzatildi: {string.Join(", ", _repaired)}");
        }
        _osVerified = verified || same && _osVerified;
        (_rules, _osHash, _osSid, _osSuspended) = (result.Rules, _current.Hash, sid, suspended);
    }

    // Bazaviy + lease'i tugamagan dars.
    private HelperPolicy Effective => _current! with { Lesson = _lesson };

    // Yangi siyosat, dars boshlanishi/tugashi yoki 60 s drift. Shu kalitdagi o'zgarish drift hisoblanadi.
    private void TakeOverBrowser()
    {
        try { browser?.TakeOver(_legacy); }
        catch (Exception e) { log?.Invoke($"brauzer jurnali tayyorlanmadi: {e.Message}"); }
    }

    private void ApplyBrowser(long now)
    {
        if (browser == null || now < _nextBrowser) return;
        _nextBrowser = now + DriftMs;
        var key = $"{_current!.Hash}/{_lesson?.Hash}";
        try
        {
            var changed = browser.Apply(Effective, _legacy, _cacheUnread);
            if (key == _browserKey && changed.Count > 0)
            {
                _repaired = [.. _repaired.Union(changed)];
                log?.Invoke($"brauzer siyosati drift'i tuzatildi: {string.Join(", ", changed)}");
            }
            _browserKey = key;
        }
        catch (Exception e) { log?.Invoke($"brauzer siyosati qo'llanmadi: {e.Message}"); }
    }

    // Faol dars (veb rejimi `off` emas) natijasi; dars tugagach receipt yuborilmaydi.
    private void ReportLesson(long now)
    {
        if (_lessonReport is { IsCompleted: true } done)
        {
            _lessonReport = null;
            if (done.IsCompletedSuccessfully) (_lessonSentKey, _nextLessonReport) = (_lessonKey, now + ReceiptMs);
            else
            {
                _lessonRetryAt = now + ReceiptRetryMs;
                log?.Invoke($"dars receipt'i yuborilmadi: {done.Exception?.InnerException?.Message}");
            }
        }
        if (_lesson is not { Mode: not "off" } lesson || browser == null)
        {
            _lessonSentKey = "";
            return;
        }
        if (_lessonReport != null || now < _lessonRetryAt) return;
        var rule = browser.Web;
        var key = $"{lesson.LessonId}/{lesson.Version}/{lesson.Hash}/{rule.State}/{rule.Code}";
        if (key == _lessonSentKey && now < _nextLessonReport) return;
        _lessonKey = key;
        _lessonReport = hub.ReceiptAsync(Body("lesson", lesson.Hash, new() { ["web.lesson"] = rule }, [], json =>
        {
            json.WriteString("lessonId", lesson.LessonId);
            json.WriteNumber("version", lesson.Version);
        }));
    }

    private void Report(long now)
    {
        if (_report != null || now < _reportRetryAt) return;
        var policy = _current!;
        var rules = new Dictionary<string, RuleResult>(_rules);
        if (browser != null)
            foreach (var (name, rule) in browser.Rules(Effective, _session?.Id)) rules[name] = rule;
        var key = $"{policy.Revision.Org}/{policy.Revision.Site}/{policy.Hash}/" +
            string.Join(',', rules.OrderBy(r => r.Key, StringComparer.Ordinal).Select(r => $"{r.Key}={r.Value.State}/{r.Value.Code}"));
        if (key == _sentKey && _repaired.Count == 0 && now < _nextReport) return;
        (_sendingKey, _sendingRepaired) = (key, _repaired);
        _report = hub.ReceiptAsync(Body("baseline", policy.Hash, rules, _repaired, json =>
        {
            json.WriteStartObject("revision");
            json.WriteNumber("org", policy.Revision.Org);
            json.WriteNumber("site", policy.Revision.Site);
            json.WriteEndObject();
        }));
        Reported(now);
    }

    private void Reported(long now)
    {
        if (_report is not { IsCompleted: true } task) return;
        _report = null;
        if (!task.IsCompletedSuccessfully)
        {
            _reportRetryAt = now + ReceiptRetryMs;
            log?.Invoke($"siyosat receipt'i yuborilmadi: {task.Exception?.InnerException?.Message}");
            return;
        }
        (_sentKey, _nextReport) = (_sendingKey, now + ReceiptMs);
        // Yuborilayotganda topilgan yangi drift saqlanadi.
        if (ReferenceEquals(_repaired, _sendingRepaired)) _repaired = [];
    }

    // `policyReceiptSchema`: `identity` qatlam kalitini yozadi (revision yoki dars).
    private static byte[] Body(string layer, string hash, Dictionary<string, RuleResult> rules, List<string> repaired, Action<Utf8JsonWriter> identity)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteString("layer", layer);
            identity(json);
            json.WriteString("hash", hash);
            json.WriteStartObject("rules");
            foreach (var (key, rule) in rules)
            {
                json.WriteStartObject(key);
                json.WriteString("state", rule.State);
                if (rule.Code != null) json.WriteString("code", rule.Code);
                json.WriteEndObject();
            }
            json.WriteEndObject();
            if (repaired.Count > 0)
            {
                json.WriteStartArray("repaired");
                foreach (var key in repaired) json.WriteStringValue(key);
                json.WriteEndArray();
            }
            json.WriteEndObject();
        }
        return buffer.ToArray();
    }
}
