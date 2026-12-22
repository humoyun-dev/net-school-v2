using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace NetSchool.Device.Helper;

// P2g dastur amallari (Go `hub/software.go`, `software`, `service/software.go`). Hubdan faqat amal turi, SHA-256, o'lcham va
// noshirlar keladi: fayl nomi, yo'l va argumentlar shu yerda belgilanadi. Fayl o'lchami, SHA-256, Authenticode imzosi va
// noshir ro'yxati o'tmaguncha hech narsa ishga tushirilmaydi.
public sealed partial record SoftwareAction(string Id, string Type, string Format, string Sha256, long Size, IReadOnlyList<string> Publishers)
{
    // Amal yo'q: null. Hub javobi ishonchsiz: yaroqsizi InvalidDataException.
    public static SoftwareAction? Parse(byte[] raw)
    {
        try
        {
            using var json = JsonDocument.Parse(raw);
            if (!json.RootElement.TryGetProperty("action", out var a) || a.ValueKind == JsonValueKind.Null) return null;
            string Text(string name) => a.GetProperty(name).GetString() ?? "";
            var (id, type, sha, size) = (Text("id"), Text("type"), Text("sha256"), a.GetProperty("size").GetInt64());
            // Eski hub yubormaydi; noma'lum qiymat ham msi (Go): o'rnatuvchi baribir tekshiradi.
            var format = a.TryGetProperty("format", out var f) && f.GetString() is "nsu" or "deb" or "rpm" or "pkg" ? f.GetString()! : "msi";
            var publishers = a.TryGetProperty("publishers", out var p) && p.ValueKind != JsonValueKind.Null
                ? p.EnumerateArray().Select(x => x.GetString() ?? "").ToList()
                : [];
            return DeviceProfile.IsUuid(id) && type is "install" or "uninstall" or "update" && HelperPolicy.ContentHash().IsMatch(sha) && size > 0 &&
                publishers.All(x => Thumbprint().IsMatch(x))
                ? new(id, type, format, sha, size, publishers)
                : throw new InvalidDataException("dastur amali yaroqsiz (id, type, sha256, size yoki publishers)");
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new InvalidDataException("dastur amali javobi o'qilmadi", e);
        }
    }

    // Windows "Thumbprint": imzolovchi sertifikatining SHA-1 i.
    [GeneratedRegex(@"\A[0-9a-f]{40}\z")]
    private static partial Regex Thumbprint();
}

// Hub'ga yuboriladigan natija (`helperSoftwareResultSchema`).
public sealed record SoftwareResult(
    string Outcome,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Code = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool RebootRequired = false)
{
    public const string Done = "done", Failed = "failed";
}

internal sealed record SoftwareEntry(string Id, SoftwareResult Result, bool Reported);

public interface ISoftwareHub
{
    Task<byte[]> SoftwareActionAsync();
    Task SoftwareResultAsync(string id, byte[] body);
    // Yangi fayl yaratadi; e'lon qilingan hajmdan oshsa InvalidDataException.
    Task DownloadAsync(string sha256, string file, long size, CancellationToken ct);
}

public interface IInstaller
{
    // Tizim ishonadigan Authenticode imzosining imzolovchi SHA-1 i (kichik harf, hex); aks holda istisno.
    // `package` tekshirish va ishga tushirish davomida ochiq turadi.
    string Signer(FileStream package, string path);
    // `msiexec /i|/x <path> /qn /norestart` chiqish kodi. `ct` bekor bo'lsa jarayon o'ldiriladi va OperationCanceledException:
    // o'ldirilgan jarayonning kodi qaytmaydi.
    Task<int> RunAsync(bool uninstall, string path, CancellationToken ct);
}

internal static class SoftwareInstall
{
    // Hub katalogi chegarasi.
    public const long MaxSize = 1L << 31;
    private static readonly TimeSpan DownloadTimeout = TimeSpan.FromHours(2), RunTimeout = TimeSpan.FromMinutes(30);

    // Istisno: natija yo'q, qayta urinish mumkin. `packages` faqat SYSTEM/Administrators yozadigan katalogni tayyorlaydi.
    // null: yangilanish drayverga topshirildi, natijasi `SelfUpdate.Finished` dan.
    public static async Task<SoftwareResult?> RunAsync(SoftwareAction a, Func<string> packages, ISoftwareHub hub, IInstaller installer,
        CancellationToken ct, Action<string>? log = null, SelfUpdate? update = null, Func<bool>? inLesson = null)
    {
        static SoftwareResult Failed(string code) => new(SoftwareResult.Failed, code);
        var self = a.Type == "update";
        if (self && (update is not { Supported: true } || a.Format != "nsu")) return Failed("not_supported");
        if (!self && a.Format != "msi") return Failed("format_unsupported");
        if (a.Type is not ("install" or "uninstall" or "update") || !HelperPolicy.ContentHash().IsMatch(a.Sha256) || a.Size is <= 0 or > MaxSize)
            throw new InvalidDataException("dastur amali yaroqsiz");

        var path = Path.Combine(packages(), a.Sha256 + (self ? ".nsu" : ".msi"));
        File.Delete(path);
        try
        {
            using (var limit = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                limit.CancelAfter(DownloadTimeout);
                try { await hub.DownloadAsync(a.Sha256, path, a.Size, limit.Token); }
                catch (InvalidDataException) { return Failed("checksum_mismatch"); }
                catch (OperationCanceledException e) when (!ct.IsCancellationRequested) { throw new TimeoutException("paket yuklanmadi: muddat o'tdi", e); }
            }
            // O'z paketimizga Authenticode emas, ichiga yig'ilgan kalit imzosi ishoniladi.
            if (self)
                return await update!.ApplyAsync(a.Id, path, async () => inLesson?.Invoke() != true &&
                    SoftwareAction.Parse(await hub.SoftwareActionAsync())?.Id == a.Id);
            // Tekshiruvdan msiexec tugaguncha ochiq (FileShare.Read): Windows'da faylni yozib, o'chirib yoki nomini almashtirib
            // bo'lmaydi, ya'ni msiexec aynan tekshirilgan baytlarni ochadi.
            using var package = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (package.Length != a.Size || Convert.ToHexStringLower(await SHA256.HashDataAsync(package, ct)) != a.Sha256)
                return Failed("checksum_mismatch");
            string signer;
            package.Position = 0;
            try { signer = installer.Signer(package, path); }
            catch (Exception e)
            {
                log?.Invoke($"paket imzosi: {e.Message}");
                return Failed("unsigned");
            }
            // Bo'sh ro'yxat: hech narsa o'rnatilmaydi va o'chirilmaydi.
            if (!a.Publishers.Contains(signer)) return Failed("publisher_not_allowed");

            ct.ThrowIfCancellationRequested();
            int exit;
            using (var limit = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                limit.CancelAfter(RunTimeout);
                try { exit = await installer.RunAsync(a.Type == "uninstall", path, limit.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return Failed("timeout"); }
            }
            return exit switch
            {
                0 => new(SoftwareResult.Done),
                3010 => new(SoftwareResult.Done, RebootRequired: true),
                1605 when a.Type == "uninstall" => new(SoftwareResult.Done, "not_installed"),
                // Kod hub sxemasiga `[a-z0-9_]` bilan sig'ishi shart: HRESULT kabi manfiy qiymatlar ishorasiz yoziladi.
                _ => Failed($"msi_{(uint)exit}"),
            };
        }
        finally
        {
            try { File.Delete(path); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { log?.Invoke($"paket o'chirilmadi: {e.Message}"); }
        }
    }
}

// `software-journal.json` (Go formati): natija yozilgach amal qayta bajarilmaydi va hub qabul qilguncha yuboriladi.
internal sealed class SoftwareJournal
{
    // Hub yakunlangan amalni qayta yubormaydi.
    private const int Keep = 100;
    private readonly string _path;
    private List<SoftwareEntry> _entries;

    private SoftwareJournal(string path, List<SoftwareEntry> entries) => (_path, _entries) = (path, entries);

    // Yo'q fayl: bo'sh jurnal. Buzilgani "bo'sh" deb o'qilmaydi (Go o'qiydi): aks holda bajarilgan amal qayta ishlardi.
    public static SoftwareJournal Open(string path)
    {
        if (HelperFiles.Read(path) is not { } raw) return new(path, []);
        List<SoftwareEntry>? entries;
        try { entries = JsonSerializer.Deserialize(raw, DeviceJson.Default.ListSoftwareEntry); }
        catch (JsonException e) { throw new InvalidDataException("dastur jurnali buzuq", e); }
        entries ??= [];
        return entries.All(e => e is { Id.Length: > 0, Result.Outcome: SoftwareResult.Done or SoftwareResult.Failed })
            ? new(path, entries)
            : throw new InvalidDataException("dastur jurnali buzuq: yozuv yaroqsiz");
    }

    public bool Done(string id) => _entries.Any(e => e.Id == id);

    public SoftwareEntry? Unreported() => _entries.FirstOrDefault(e => !e.Reported);

    public void Add(string id, SoftwareResult result) => Save([.. _entries.TakeLast(Keep - 1), new(id, result, false)]);

    public void MarkReported(string id) => Save([.. _entries.Select(e => e.Id == id ? e with { Reported = true } : e)]);

    private void Save(List<SoftwareEntry> entries)
    {
        HelperFiles.Write(_path, JsonSerializer.SerializeToUtf8Bytes(entries, DeviceJson.Default.ListSoftwareEntry));
        _entries = entries;
    }
}

internal static class HubReports
{
    // Hub so'rovning o'zini rad etdi: qayta yuborish natijani o'zgartirmaydi. 401 (soat yoki kalit), 408 va 429 vaqtinchalik.
    public static bool Rejected(Exception? error) =>
        error is HubException { Kind: HubErrorKind.Http, Status: >= 400 and < 500 and not (401 or 408 or 429) };
}

// Lock-state ishorasi bo'yicha amalni oladi, fonda bajaradi (yuklash va msiexec daqiqalab davom etadi) va natijani hub qabul
// qilguncha yuboradi. `Step`, `Hint`, `Stop` bitta oqimdan (xizmat sikli); bir vaqtda bitta amal.
public sealed class SoftwareAgent(ISoftwareHub hub, IInstaller installer, Func<string> packages, string journalPath, Action<string>? log = null,
    SelfUpdate? update = null)
{
    private const long RetryMs = 30_000;
    // Yuklash urinishlari (xotirada: qayta ishga tushgan xizmat yana urinadi).
    private const int Attempts = 5;

    private readonly CancellationTokenSource _stop = new();
    private readonly Dictionary<string, int> _attempts = [];
    private SoftwareJournal? _journal;
    private string _want = "";
    private Task<byte[]>? _fetch;
    private (string Id, Task<SoftwareResult?> Task, long Started)? _job;
    private volatile bool _lesson;
    private bool _saidWaiting;
    private (string Id, SoftwareResult Result)? _result;
    private (string Id, Task Task)? _report;
    private long _openAt, _fetchAt, _reportAt;

    // Jurnal ochilgan, ya'ni amal bajarila oladi: shundagina hub'ga `software` e'lon qilinadi (aks holda target'lar javobsiz kutardi).
    public bool Ready => _journal != null;
    internal bool Busy => _fetch != null || _job != null || _report != null;
    internal Task? Running => _job?.Task;

    public string[] Features => update is { Supported: true } ? ["software", "update"] : ["software"];

    // Hubga yetildi: yangilanish drayveri shuni kutadi.
    public void Online() => update?.Alive();

    // lock-state'dagi kutilayotgan amal ID'si (null: yo'q) va dars holati.
    public void Hint(string? id, bool lesson = false)
    {
        _lesson = lesson;
        if ((id ?? "") == _want) return;
        // Eski ishora bo'yicha boshlangan so'rov javobi tashlanadi: bekor qilingan amal bajarilmasin.
        (_want, _fetch, _fetchAt) = (id ?? "", null, 0);
    }

    // Faqat helper katalogi tekshirilgach (jurnal va yuklanmalar shu yerda).
    public void Step(long now)
    {
        if (_journal == null)
        {
            if (now < _openAt) return;
            try { _journal = SoftwareJournal.Open(journalPath); }
            catch (Exception e)
            {
                _openAt = now + RetryMs;
                log?.Invoke($"dastur amallari to'xtatildi: {e.Message}");
                return;
            }
        }
        Finish();
        // Natija yozilmaguncha yangi amal olinmaydi va hech narsa yuborilmaydi.
        if (!Save()) return;
        if (update?.Finished() is { } finished)
        {
            if (!_journal.Done(finished.Id))
            {
                (_result, _reportAt) = (finished, 0);
                log?.Invoke($"yangilanish {finished.Id} natijasi: {finished.Result.Outcome} {finished.Result.Code}");
                if (!Save()) return;
            }
            update.Clear();
        }
        Report(now);
        Fetch(now);
    }

    // Kutmasdan bekor qiladi; natijani `Stop` saqlaydi.
    public void Cancel() => _stop.Cancel();

    // Yuklash va msiexec bekor qilinadi (Windows Installer o'z tranzaksiyasini yakunlaydi yoki qaytaradi); tugamagan amal
    // jurnalga yozilmaydi va keyingi ishga tushishda qayta bajariladi. `persist` false: jurnal Go helper'niki.
    public void Stop(bool persist)
    {
        _stop.Cancel();
        try { _job?.Task.Wait(TimeSpan.FromSeconds(2)); }
        catch (AggregateException) { }
        if (!persist || _journal == null) return;
        Finish();
        Save();
    }

    private void Fetch(long now)
    {
        if (_job != null || _want.Length == 0 || _journal!.Done(_want)) return;
        // Drayver o'rnatayotganda boshqa amal olinmaydi (msiexec band va shu yangilanish qayta boshlanmasin). Qaytish
        // bajarilmaguncha va qayta yuklash kutilayotganda ham: sababi bir marta yoziladi.
        if (update?.Plan() is { } plan)
        {
            if (plan.Phase is "rollback" or "reboot" && !_saidWaiting)
            {
                _saidWaiting = true;
                log?.Invoke(plan.Phase == "reboot"
                    ? "yangilanish qayta yuklashni kutmoqda: kompyuterni qayta ishga tushiring, ungacha boshqa dastur amallari kutadi"
                    : "yangilanishdan qaytish hali bajarilmadi: boshqa dastur amallari kutadi (drayver har yonishda qayta urinadi)");
            }
            return;
        }
        if (_fetch == null)
        {
            if (now < _fetchAt) return;
            _fetchAt = now + RetryMs;
            _fetch = hub.SoftwareActionAsync();
        }
        if (_fetch is not { IsCompleted: true } fetch) return;
        _fetch = null;
        SoftwareAction? action;
        try { action = SoftwareAction.Parse(fetch.GetAwaiter().GetResult()); }
        catch (Exception e)
        {
            log?.Invoke($"dastur amali olinmadi: {e.Message}");
            return;
        }
        if (action == null || _journal.Done(action.Id)) return;
        log?.Invoke($"dastur amali {action.Id} ({action.Type} {action.Sha256}) boshlandi");
        var token = _stop.Token;
        _job = (action.Id, Task.Run(() => SoftwareInstall.RunAsync(action, packages, hub, installer, token, log, update, () => _lesson)), now);
    }

    private void Finish()
    {
        if (_job is not { Task.IsCompleted: true } job) return;
        _job = null;
        SoftwareResult? result;
        try { result = job.Task.GetAwaiter().GetResult(); }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested) { return; }
        catch (UpdateDeferredException)
        {
            // Urinish sanalmaydi: dars tugaguncha kutiladi.
            _fetchAt = job.Started + RetryMs;
            return;
        }
        catch (Exception e)
        {
            var attempt = _attempts[job.Id] = _attempts.GetValueOrDefault(job.Id) + 1;
            log?.Invoke($"dastur amali {job.Id} bajarilmadi ({attempt}-urinish): {e.Message}");
            if (attempt < Attempts)
            {
                _fetchAt = job.Started + RetryMs;
                return;
            }
            result = new(SoftwareResult.Failed, "download_failed");
        }
        _attempts.Remove(job.Id);
        // Drayverga topshirildi: natijani `update.Finished` beradi.
        if (result == null) return;
        (_result, _reportAt) = ((job.Id, result), 0);
        log?.Invoke($"dastur amali {job.Id} natijasi: {result.Outcome} {result.Code}");
    }

    private bool Save()
    {
        if (_result is not { } pending) return true;
        try { _journal!.Add(pending.Id, pending.Result); }
        catch (Exception e)
        {
            log?.Invoke($"dastur jurnali yozilmadi: {e.Message}");
            return false;
        }
        _result = null;
        return true;
    }

    private void Report(long now)
    {
        if (_report is { } sent)
        {
            if (!sent.Task.IsCompleted) return;
            _report = null;
            if (!sent.Task.IsCompletedSuccessfully)
            {
                var error = sent.Task.Exception?.InnerException;
                if (!HubReports.Rejected(error))
                {
                    _reportAt = now + RetryMs;
                    log?.Invoke($"dastur amali {sent.Id} natijasi yuborilmadi: {error?.Message}");
                    return;
                }
                log?.Invoke($"hub dastur amali {sent.Id} natijasini rad etdi, qayta yuborilmaydi: {error!.Message}");
            }
            try { _journal!.MarkReported(sent.Id); }
            catch (Exception e)
            {
                _reportAt = now + RetryMs;
                log?.Invoke($"dastur jurnali yozilmadi: {e.Message}");
            }
        }
        if (now < _reportAt || _journal!.Unreported() is not { } next) return;
        _report = (next.Id, hub.SoftwareResultAsync(next.Id, JsonSerializer.SerializeToUtf8Bytes(next.Result, DeviceJson.Default.SoftwareResult)));
    }
}
