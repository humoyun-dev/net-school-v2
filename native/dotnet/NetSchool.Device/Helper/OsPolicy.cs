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

// `helperPolicySchema` ning OS qismi (Go `hub.ParseBaselinePolicy`; brauzer va dars — Task 15).
public sealed partial record HelperPolicy(BaselineRevision Revision, string Hash, OsRules Os, WallpaperImage? Image, Suspension? Suspension, int DroppedApps)
{
    [GeneratedRegex(@"\A[0-9a-f]{64}\z")]
    internal static partial Regex ContentHash();

    [GeneratedRegex(@"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z")]
    private static partial Regex Uuid();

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

            var os = baseline.GetProperty("document").GetProperty("os");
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
            return new HelperPolicy(parsed, hash, rules, image, suspension, apps.Count - allowed.Count);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new InvalidDataException("siyosat javobi yaroqsiz", e);
        }
    }

    private static string Text(JsonElement item, string name) => item.TryGetProperty(name, out var value) ? value.GetString() ?? "" : "";
}

// Go `service.PolicyAgent` ning OS qismi: siyosatni o'z kaliti bilan oladi, keshlaydi (oflayn ham amalda), `os.*` qoidalarini
// qo'llaydi, 60 s da drift'ni tuzatadi va natijani hubga yuboradi. Bitta oqim (xizmat sikli): hub so'rovi, konsol
// foydalanuvchisi tekshiruvi (DC'ni kutishi mumkin) va AppLocker (PowerShell) kutilmaydi.
public sealed class OsPolicyAgent(IPolicyHub hub, OsEngine engine, Func<uint, ConsoleUser> console, string cachePath, IClock clock, Action<string>? log = null,
    AsyncAppBlock? appBlock = null, CancellationTokenSource? stop = null)
{
    private const long DriftMs = 60_000, RefreshMs = 300_000, RetryMs = 30_000, ReceiptMs = 300_000, ReceiptRetryMs = 5_000;

    private HelperPolicy? _current;
    private bool _loaded, _needFetch, _osVerified, _osSuspended;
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

    // Siyosat hali olinmagan bo'lsa null: UI oxirgi holatini saqlaydi.
    public WallpaperState? Wallpaper => _current is { } p ? new WallpaperState(p.Os.LockWallpaper, p.Image) : null;

    // Lock-state ishorasi: revision farq qilsa yoki istisno yangi bo'lsa to'liq siyosat olinadi; istisno yo'q bo'lsa u darhol bekor.
    public void Hint(BaselineRevision? revision, string? suspension)
    {
        if (suspension == null) _suspension = "";
        // So'rov yo'lda bo'lsa keyingi ishora (5 s) yangi javob bilan solishtiradi.
        if (_fetch != null) return;
        if (suspension != null && suspension != _suspension) _needFetch = true;
        if (revision != null && _current?.Revision != revision) _needFetch = true;
    }

    public void Step((uint Id, string UserSid)? session)
    {
        var now = clock.UptimeMs;
        appBlock?.Pump();
        if (!_loaded) LoadCache();
        Fetched(now);
        if (_fetch == null && now >= _retryAt && (_needFetch || now >= _refreshAt))
        {
            (_needFetch, _fetchStarted) = (false, now);
            _fetch = hub.PolicyAsync();
            Fetched(now);
        }
        Reported(now);
        if (_current == null) return;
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

    private void LoadCache()
    {
        _loaded = true;
        try
        {
            if (HelperFiles.Read(cachePath) is { } raw) _current = HelperPolicy.Parse(raw);
        }
        catch (Exception e) { log?.Invoke($"siyosat keshi o'qilmadi: {e.Message}"); }
        if (_current == null) _needFetch = true;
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
        try { HelperFiles.Write(cachePath, raw); }
        catch (Exception e) { log?.Invoke($"bazaviy siyosat keshlanmadi: {e.Message}"); }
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
            _repaired = result.Repaired;
            log?.Invoke($"siyosat drift'i tuzatildi: {string.Join(", ", _repaired)}");
        }
        _osVerified = verified || same && _osVerified;
        (_rules, _osHash, _osSid, _osSuspended) = (result.Rules, _current.Hash, sid, suspended);
    }

    private void Report(long now)
    {
        if (_report != null || now < _reportRetryAt) return;
        var policy = _current!;
        var key = $"{policy.Revision.Org}/{policy.Revision.Site}/{policy.Hash}/" +
            string.Join(',', _rules.OrderBy(r => r.Key, StringComparer.Ordinal).Select(r => $"{r.Key}={r.Value.State}/{r.Value.Code}"));
        if (key == _sentKey && _repaired.Count == 0 && now < _nextReport) return;
        (_sendingKey, _sendingRepaired) = (key, _repaired);
        _report = hub.ReceiptAsync(Receipt(policy, _rules, _repaired));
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

    // `policyReceiptSchema` (baseline qatlami).
    private static byte[] Receipt(HelperPolicy policy, Dictionary<string, RuleResult> rules, List<string> repaired)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteString("layer", "baseline");
            json.WriteStartObject("revision");
            json.WriteNumber("org", policy.Revision.Org);
            json.WriteNumber("site", policy.Revision.Site);
            json.WriteEndObject();
            json.WriteString("hash", policy.Hash);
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
