using System.Text.Json;
using System.Text.Json.Serialization;

namespace NetSchool.Device.Helper;

// P2h (dizayn §5.3): lokal admin hisobni standartga o'tkazish va qaytarish hamda hisoblar inventari (Go `accounts`,
// `hub/account.go`, `service/account.go`). Qaror faqat jonli tizimdan (IAccountSystem) olinadi. Domen/Entra hisoblari,
// guruhlar va ichki Administrator o'zgartirilmaydi; oxirgi lokal admin olinmaydi.
public sealed record AccountAction(string Id, string Type, IReadOnlyList<string> Accounts)
{
    public const string Demote = "demote", Restore = "restore";

    // Amal yo'q: null. Nomlar faqat lokal (domen ajratgichisiz); yaroqsiz javob InvalidDataException.
    public static AccountAction? Parse(byte[] raw)
    {
        try
        {
            using var json = JsonDocument.Parse(raw);
            if (!json.RootElement.TryGetProperty("action", out var a) || a.ValueKind == JsonValueKind.Null) return null;
            var (id, type) = (a.GetProperty("id").GetString() ?? "", a.GetProperty("type").GetString() ?? "");
            var names = a.GetProperty("accounts").EnumerateArray().Select(n => n.GetString() ?? "").ToList();
            if (!DeviceProfile.IsUuid(id) || type is not (Demote or Restore) || names.Count is 0 or > 10)
                throw new InvalidDataException("hisob amali yaroqsiz (id, type yoki hisoblar soni)");
            if (names.Any(n => string.IsNullOrWhiteSpace(n) || n.EnumerateRunes().Count() > 104 || n.AsSpan().IndexOfAny(@"\/@") >= 0 || n.Any(char.IsControl)))
                throw new InvalidDataException("hisob amalida yaroqsiz nom");
            return new(id, type, names);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new InvalidDataException("hisob amali javobi o'qilmadi", e);
        }
    }
}

// Bitta so'ralgan hisobning natijasi; Account so'rovdagi nomning aynan o'zi.
public sealed record AccountResult(string Account, string Outcome, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Code = null);

internal sealed record AccountResultsBody(List<AccountResult> Results);

public sealed record AdminMember(string Sid, string Name, string Kind, bool Enabled, bool Builtin)
{
    public const string Local = "local", Domain = "domain", Group = "group";
}

// Status hisobotidagi inventar (`helperInventorySchema`). `consoleUser: null` — hech kim kirmagan (maydon tushirilmaydi).
public sealed record AccountInventory(IReadOnlyList<AdminMember> Admins, ConsoleUser? ConsoleUser, bool DomainJoined, string Edition, int Build,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? Demoted = null);

public interface IAccountSystem
{
    // Lokal Administrators guruhining bevosita a'zolari. Birorta a'zoning holati ham o'qilmasa istisno.
    IReadOnlyList<AdminMember> Admins();
    // Nom bo'yicha hisob yoki guruh (registrga sezgir emas); null: bunday nom yo'q.
    AdminMember? Lookup(string name);
    // Lokal Users/Administrators a'zoligi; allaqachon o'sha holatda bo'lsa xato emas.
    void AddUser(string sid);
    void AddAdmin(string sid);
    void RemoveAdmin(string sid);
    // Sessiya foydalanuvchisi; Admin — tokenida (linked token bilan) Administrators bor, deny-only ham.
    ConsoleUser Console(uint session);
    (bool DomainJoined, string Edition, int Build) Host();
}

public interface IAccountHub
{
    Task<byte[]> AccountActionAsync();
    Task AccountResultAsync(string id, byte[] body);
}

public static class AccountRules
{
    // SID_NAME_USE: user 1, group 2, alias 4, well-known group 5.
    public const int SidTypeUser = 1;

    // `DOMEN\nom` va SID turidan a'zo turi. Lokal hisob nomi kompyuter qismisiz qaytadi (panel va amallar shu nom bilan).
    public static (string Kind, string Name) Classify(string computer, string domainAndName, int sidUse)
    {
        if (sidUse is 2 or 4 or 5) return (AdminMember.Group, domainAndName);
        var slash = domainAndName.IndexOf('\\');
        return slash >= 0 && string.Equals(domainAndName[..slash], computer, StringComparison.OrdinalIgnoreCase)
            ? (AdminMember.Local, domainAndName[(slash + 1)..])
            : (AdminMember.Domain, domainAndName);
    }

    // UF_ACCOUNTDISABLE emas va muddati (1970 dan soniya; TIMEQ_FOREVER — muddatsiz) o'tmagan. Lockout hisoblanmaydi.
    public static bool Enabled(uint flags, uint acctExpires, long unixSeconds) =>
        (flags & 0x2) == 0 && (acctExpires == uint.MaxValue || unixSeconds < acctExpires);
}

internal sealed record DemotedAccount(string Sid, string Name);
internal sealed record ProcessedAction(string Id, List<AccountResult>? Results, bool Reported);
internal sealed record AccountsFile(List<DemotedAccount>? Demoted, List<ProcessedAction>? Processed);

// `accounts-journal.json` (Go formati): faqat o'zimiz o'tkazgan hisoblar va bajarilgan amallar. Buzilgan jurnal "bo'sh" deb
// o'qilmaydi: u qaytarishning yagona manbasi.
internal sealed class AccountJournal
{
    private const int MaxProcessed = 50;
    private readonly Action<byte[]> _save;

    public List<DemotedAccount> Demoted { get; }
    public List<ProcessedAction> Processed { get; }

    public static AccountJournal Open(string path) => new(HelperFiles.Read(path), bytes => HelperFiles.Write(path, bytes));

    // `raw` null: jurnal hali yo'q.
    public AccountJournal(byte[]? raw, Action<byte[]> save)
    {
        _save = save;
        AccountsFile? file;
        try { file = raw == null ? new(null, null) : JsonSerializer.Deserialize(raw, DeviceJson.Default.AccountsFile); }
        catch (JsonException e) { throw new InvalidDataException("hisoblar jurnali buzuq", e); }
        (Demoted, Processed) = (file?.Demoted ?? [], file?.Processed ?? []);
        if (file == null || !Demoted.All(d => d is { Sid.Length: > 0, Name.Length: > 0 }) || !Processed.All(p => p is { Id.Length: > 0 }))
            throw new InvalidDataException("hisoblar jurnali buzuq: yozuv yaroqsiz");
    }

    public bool Done(string id) => Processed.Any(p => p.Id == id);

    public ProcessedAction? Unreported() => Processed.FirstOrDefault(p => !p.Reported);

    // Saqlash yiqilsa ham xotirada belgilanadi: natija qayta yuborilmaydi.
    public void MarkReported(string id)
    {
        var i = Processed.FindIndex(p => p.Id == id);
        if (i < 0) return;
        Processed[i] = Processed[i] with { Reported = true };
        Persist();
    }

    public void Persist() => _save(JsonSerializer.SerializeToUtf8Bytes(new AccountsFile(Demoted, Processed), DeviceJson.Default.AccountsFile));

    public void Record(string id, List<AccountResult> results)
    {
        Processed.Add(new(id, results, false));
        if (Processed.Count > MaxProcessed) Processed.RemoveRange(0, Processed.Count - MaxProcessed);
        // Restore'da jurnaldan o'chirish shu bitta saqlashda: u natijasiz diskka tushmaydi.
        Persist();
    }
}

internal static class AccountExecution
{
    private const string Relogon = "relogon_required", AlreadyStandard = "already_standard", NotLocal = "not_local", Builtin = "builtin_account",
        NoOtherAdmin = "no_other_admin", NotFound = "account_not_found", NotJournaled = "not_journaled", SystemError = "system_error";

    // Amalni bajaradi, har so'ralgan hisobga bitta natija qaytaradi va amalni bajarilgan deb yozadi. Qadamlar takrorga
    // chidamli: yozuvdan oldin uzilsa qayta bajarish `done` beradi. `ct` bekor bo'lsa hech bir huquq o'zgartirilmaydi va amal
    // bajarilgan deb yozilmaydi.
    public static List<AccountResult> Execute(IAccountSystem system, AccountJournal journal, AccountAction action, string consoleSid,
        CancellationToken ct, Action<string>? log = null)
    {
        var run = new Run(system, journal, consoleSid, ct, log);
        var results = action.Type switch
        {
            AccountAction.Demote => run.DemoteAll(action.Accounts),
            AccountAction.Restore => action.Accounts.Select(run.RestoreOne).ToList(),
            _ => action.Accounts.Select(name => run.Broken(name, new InvalidDataException($"noma'lum amal turi {action.Type}"))).ToList(),
        };
        ct.ThrowIfCancellationRequested();
        try { journal.Record(action.Id, results); }
        catch (Exception e) { log?.Invoke($"hisoblar jurnali saqlanmadi: {e.Message}"); }
        return results;
    }

    private static AccountResult Done(string name, string? code = null) => new(name, SoftwareResult.Done, code);
    private static AccountResult Failed(string name, string code) => new(name, SoftwareResult.Failed, code);

    private sealed class Run(IAccountSystem system, AccountJournal journal, string consoleSid, CancellationToken ct, Action<string>? log)
    {
        public AccountResult Broken(string name, Exception error)
        {
            log?.Invoke($"hisob amali, \"{name}\": {error.Message}");
            return Failed(name, SystemError);
        }

        public List<AccountResult> DemoteAll(IReadOnlyList<string> names)
        {
            IReadOnlyList<AdminMember> admins;
            try { admins = system.Admins(); }
            // Adminlar ro'yxati noma'lum: hech kim olinmaydi.
            catch (Exception e) { return names.Select(n => Broken(n, e)).ToList(); }
            var isAdmin = admins.Select(a => a.Sid).ToHashSet(StringComparer.Ordinal);

            // Avval hamma nishon aniqlanadi: "boshqa admin qoladimi" butun to'plam bo'yicha tekshiriladi.
            var results = new AccountResult?[names.Count];
            var targets = new Dictionary<int, string>();
            for (var i = 0; i < names.Count; i++)
            {
                var name = names[i];
                try
                {
                    var m = system.Lookup(name);
                    if (m == null) results[i] = Failed(name, NotFound);
                    else if (m.Kind != AdminMember.Local) results[i] = Failed(name, NotLocal);
                    else if (m.Builtin || m.Sid.EndsWith("-500", StringComparison.Ordinal)) results[i] = Failed(name, Builtin);
                    else if (!isAdmin.Contains(m.Sid)) results[i] = Done(name, AlreadyStandard);
                    else targets[i] = m.Sid;
                }
                catch (Exception e) { results[i] = Broken(name, e); }
            }
            // Domen hisoblari va guruhlar hisobga olinmaydi: hub yoki DC'siz ularga kirib bo'lmasligi mumkin.
            var demoted = targets.Values.ToHashSet(StringComparer.Ordinal);
            var remains = admins.Any(m => m.Kind == AdminMember.Local && m.Enabled && !demoted.Contains(m.Sid));
            foreach (var (i, sid) in targets)
                results[i] = remains ? DemoteOne(names[i], sid) : Failed(names[i], NoOtherAdmin);
            return results.Select(r => r!).ToList();
        }

        // Tartib muhim: Users'ga qo'shish, jurnalga yozish, shundan keyingina Administrators'dan chiqarish. Chiqarish yiqilsa
        // jurnal yozuvi qoladi (qaytarish zararsiz).
        private AccountResult DemoteOne(string name, string sid)
        {
            try
            {
                ct.ThrowIfCancellationRequested();
                system.AddUser(sid);
                if (journal.Demoted.All(d => d.Sid != sid))
                {
                    ct.ThrowIfCancellationRequested();
                    journal.Demoted.Add(new(sid, name));
                    try { journal.Persist(); }
                    catch
                    {
                        journal.Demoted.RemoveAt(journal.Demoted.Count - 1);
                        throw;
                    }
                }
                ct.ThrowIfCancellationRequested();
                system.RemoveAdmin(sid);
            }
            catch (Exception e) when (e is not OperationCanceledException) { return Broken(name, e); }
            // Ochiq sessiya admin tokenini chiqquncha saqlaydi; majburiy logoff yo'q.
            return Done(name, sid == consoleSid ? Relogon : null);
        }

        // Jurnaldagi SID bo'yicha: shu nomli, lekin boshqa (qayta yaratilgan) hisob admin qilinmaydi.
        public AccountResult RestoreOne(string name)
        {
            try
            {
                var m = system.Lookup(name);
                var i = journal.Demoted.FindIndex(d => m != null ? d.Sid == m.Sid : string.Equals(d.Name, name, StringComparison.OrdinalIgnoreCase));
                if (i < 0) return Failed(name, NotJournaled);
                if (m == null) return Failed(name, NotFound);
                if (m.Kind != AdminMember.Local || m.Builtin) return Failed(name, NotLocal);
                ct.ThrowIfCancellationRequested();
                system.AddAdmin(m.Sid);
                journal.Demoted.RemoveAt(i);
                return Done(name);
            }
            catch (Exception e) when (e is not OperationCanceledException) { return Broken(name, e); }
        }
    }
}

// Lock-state ishorasi bo'yicha amalni oladi, fonda bir marta bajaradi va natijani hub qabul qilguncha (yoki rad etguncha)
// yuboradi; inventarni ham shu yig'adi (60 s da, sessiya almashganda va amaldan keyin). Fondagi ish bir vaqtda bitta: DC javob
// bermasa ham xizmat sikli kutmaydi. `Step`, `Hint`, `Stop` bitta oqimdan.
public sealed class AccountAgent(IAccountHub hub, IAccountSystem system, string journalPath, Action<string>? log = null)
{
    private const long RetryMs = 30_000, InventoryMs = 60_000;
    // helperInventorySchema chegaralari.
    private const int MaxAdmins = 100, MaxName = 256, MaxEdition = 64, MaxDemoted = 100;

    private readonly CancellationTokenSource _stop = new();
    private AccountJournal? _journal;
    private string _want = "";
    private Task<byte[]>? _fetch;
    private (string Id, Task<List<AccountResult>> Task)? _job;
    private (Task<AccountInventory> Task, (uint Id, string UserSid)? Session)? _collect;
    private AccountInventory? _inventory;
    private (string Id, Task Task)? _report;
    // O'tkazilgan hisoblar nomi: jurnal fondagi amalniki bo'lganda o'qilmaydi.
    private List<string> _demoted = [];
    private (uint Id, string UserSid)? _session;
    private long _openAt, _fetchAt, _reportAt, _inventoryAt;

    internal bool Busy => _fetch != null || _job != null || _collect != null || _report != null;
    internal Task? Running => _job?.Task;

    public AccountInventory? Inventory => _inventory == null || _demoted.Count == 0 ? _inventory : _inventory with { Demoted = _demoted };

    public void Hint(string? id)
    {
        if ((id ?? "") == _want) return;
        (_want, _fetch, _fetchAt) = (id ?? "", null, 0);
    }

    // `dirReady` false: helper katalogi tekshirilmagan, jurnalga tegilmaydi (inventar baribir yig'iladi).
    public void Step(long now, (uint Id, string UserSid)? session, bool dirReady)
    {
        if (session != _session) (_session, _inventoryAt) = (session, now);
        Collected();
        if (dirReady && Open(now))
        {
            Executed();
            Report(now);
            Fetch(now);
        }
        if (_job == null && _collect == null && now >= _inventoryAt)
        {
            _inventoryAt = now + InventoryMs;
            _collect = (Task.Run(() => Collect(system, session)), session);
        }
    }

    // Kutmasdan bekor qiladi: bundan keyin hech bir huquq o'zgarmaydi.
    public void Cancel() => _stop.Cancel();

    // Keyingi huquq o'zgarishi bekor; davom etayotgan bitta chaqiruv 2 s kutiladi (DC javob bermasa tashlab ketiladi).
    public void Stop()
    {
        _stop.Cancel();
        try { _job?.Task.Wait(TimeSpan.FromSeconds(2)); }
        catch (AggregateException) { }
    }

    private bool Open(long now)
    {
        if (_journal != null) return true;
        if (now < _openAt) return false;
        try
        {
            _journal = AccountJournal.Open(journalPath);
            _demoted = Names(_journal);
            return true;
        }
        catch (Exception e)
        {
            _openAt = now + RetryMs;
            log?.Invoke($"hisob amallari to'xtatildi: {e.Message}");
            return false;
        }
    }

    private static List<string> Names(AccountJournal journal) => journal.Demoted.Select(d => d.Name).Take(MaxDemoted).ToList();

    private void Fetch(long now)
    {
        // Fonda ish bor paytda hub qayta-qayta so'ralmaydi.
        if (_job != null || _collect != null || _want.Length == 0 || _journal!.Done(_want)) return;
        if (_fetch == null)
        {
            if (now < _fetchAt) return;
            _fetchAt = now + RetryMs;
            _fetch = hub.AccountActionAsync();
        }
        if (_fetch is not { IsCompleted: true } fetch) return;
        _fetch = null;
        AccountAction? action;
        try { action = AccountAction.Parse(fetch.GetAwaiter().GetResult()); }
        catch (Exception e)
        {
            log?.Invoke($"hisob amali olinmadi: {e.Message}");
            return;
        }
        if (action == null || _journal.Done(action.Id)) return;
        var (journal, console, token) = (_journal, _session?.UserSid ?? "", _stop.Token);
        _job = (action.Id, Task.Run(() => AccountExecution.Execute(system, journal, action, console, token, log)));
    }

    private void Executed()
    {
        if (_job is not { Task.IsCompleted: true } job) return;
        _job = null;
        if (job.Task.IsCompletedSuccessfully)
            log?.Invoke($"hisob amali {job.Id} bajarildi: {string.Join(", ", job.Task.Result.Select(r => $"{r.Account}: {r.Outcome} {r.Code}".TrimEnd()))}");
        else if (job.Task.Exception is { } error)
            log?.Invoke($"hisob amali {job.Id} uzildi: {error.InnerException?.Message}");
        _demoted = Names(_journal!);
        // Uzilgan amal darhol qayta olinmaydi: keyingi urinish 30 s dan keyin.
        if (job.Task.IsCompletedSuccessfully) (_fetchAt, _reportAt) = (0, 0);
        _inventoryAt = 0;
    }

    private void Report(long now)
    {
        // Jurnal fondagi amalniki.
        if (_job != null) return;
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
                    log?.Invoke($"hisob amali {sent.Id} natijasi yuborilmadi: {error?.Message}");
                    return;
                }
                log?.Invoke($"hub hisob amali {sent.Id} natijasini rad etdi, qayta yuborilmaydi: {error!.Message}");
            }
            try { _journal!.MarkReported(sent.Id); }
            catch (Exception e) { log?.Invoke($"hisoblar jurnali saqlanmadi: {e.Message}"); }
        }
        if (now < _reportAt || _journal!.Unreported() is not { } next) return;
        var body = JsonSerializer.SerializeToUtf8Bytes(new AccountResultsBody(next.Results ?? []), DeviceJson.Default.AccountResultsBody);
        _report = (next.Id, hub.AccountResultAsync(next.Id, body));
    }

    private void Collected()
    {
        if (_collect is not { Task.IsCompleted: true } done) return;
        _collect = null;
        if (done.Task.Exception is { } error) log?.Invoke($"inventar: {error.InnerException?.Message}");
        // Natija kelguncha sessiya almashgan bo'lsa tashlanadi. O'qilmagan inventar yuborilmaydi: bo'sh ro'yxat yoki
        // `consoleUser: null` noto'g'ri da'vo bo'lardi.
        if (done.Session == _session) _inventory = done.Task.IsCompletedSuccessfully ? done.Task.Result : null;
    }

    internal static AccountInventory Collect(IAccountSystem system, (uint Id, string UserSid)? session)
    {
        var admins = system.Admins();
        var (domain, edition, build) = system.Host();
        // shortcut: sxema 100 tagacha a'zo qabul qiladi, ortig'i tashlanadi; sig'maydigan maktab chiqsa chegarani oshiring.
        // Bo'sh nom: o'chirilgan yoki hozir aniqlanmaydigan SID.
        var members = admins.Take(MaxAdmins).Select(m => m with { Name = Clip(m.Name.Length == 0 ? m.Sid : m.Name, MaxName) }).ToList();
        ConsoleUser? console = null;
        if (session is { } s)
        {
            var user = system.Console(s.Id);
            console = user with { Name = Clip(user.Name, MaxName) };
        }
        return new(members, console, domain, Clip(edition, MaxEdition), build);
    }

    // Hub sxemasi uzunlikni UTF-16 birliklarida sanaydi; juft belgi o'rtasidan kesilmaydi.
    private static string Clip(string s, int max) => s.Length <= max ? s : s[..(char.IsHighSurrogate(s[max - 1]) ? max - 1 : max)];
}
