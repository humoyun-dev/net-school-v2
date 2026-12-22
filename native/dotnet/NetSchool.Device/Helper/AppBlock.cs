using System.Text.Json;

namespace NetSchool.Device.Helper;

// Bitta qoida natijasi (`ruleResultSchema`).
public sealed record RuleResult(string State, string? Code = null)
{
    public static readonly RuleResult Applied = new("applied");
    public static readonly RuleResult Unsupported = new("unsupported");
    public static RuleResult Failed(string code) => new("failed", code);
}

// MDM bridge'dagi bitta AppLocker yozuvi (CSP tuguni).
public sealed record AppLockerInstance(string Class, string ParentId, string InstanceId, string Policy);

// Windows porti (`AppLockerBridge`; sinovda soxta).
public interface IAppLockerSystem
{
    int Build();
    bool DomainJoined();
    // `HKLM\SOFTWARE\Policies\Microsoft\Windows\SrpV2` ostida qoida bormi (lokal yoki GPO).
    bool SrpV2Rules();
    // To'rt klassdagi hamma yozuv.
    IReadOnlyList<AppLockerInstance> Instances();
    // Bizning ParentID ostida yaratadi yoki almashtiradi; policy — HTML-encode qilingan RuleCollection XML.
    void Write(string instanceId, string policy);
    void RemoveOurs();
    // `%WINDIR%\System32\AppLocker\MDM` ichidagi fayllar soni.
    int PolicyFiles();
    IReadOnlyList<AppxPackage> Packages();
    // AppIDSvc start turi va ishlayaptimi; StartService uni Automatic qilib ishga tushiradi.
    (uint StartType, bool Running) Service();
    void StartService();
    void RestoreService(uint startType);
}

// `os.blockAppInstall` engine porti. null — natija hali tekshirilmoqda (receiptga chiqmaydi).
public interface IAppBlock
{
    (RuleResult Result, bool Changed)? Apply(IReadOnlyList<AllowedApp> allowed);
    // Fondagi oxirgi olib tashlash xatosi yoki null.
    string? Suspend();
    string? Restore();
}

// Go `applocker.Block`: AppLocker qoidalari, ularning jurnali (`applocker-journal.json`) va paketlar ro'yxati
// (`appx-snapshot.json`), ikkalasi Go formatida. Sinxron: xizmat uni fonda chaqiradi (`AsyncAppBlock`).
public sealed class AppBlock(IAppLockerSystem system, string journalPath, string snapshotPath, IClock clock, Action<string>? log = null)
{
    // Windows 10 2004: undan eskisida `unsupported/os_version`.
    private const int MinBuild = 19041;
    // Barqaror holatda Instances() (PowerShell) bundan tez-tez o'qilmaydi.
    private const long ReadMs = 5 * 60_000;
    private const uint AutoStart = 2;

    private sealed class Journal
    {
        // AppIDSvc'ning biz tekkunga qadar start turi; bir marta yoziladi.
        public uint StartType;
        // Yozilgan (hozir bo'lishi mumkin) kolleksiyalar; olib tashlash tekshirilgach bo'shatiladi.
        public List<string> Written = [];
        // Oxirgi muvaffaqiyatli qo'llangan XML hash'i: qoidalar undan farq qilsa — drift; hash o'zgargan bo'lsa — siyosat o'zgargan.
        public string Want = "";
    }

    // Instances() o'qilgan oxirgi tekshiruv natijasi (applied, begona yozuv yoki bridge xatosi) va vaqti.
    private RuleResult? _last;
    private long _readAt;
    private string _allowKey = "";
    // Shu jarayonda AppIDSvc start turini qaytarishga urinilgan (spike: rad etiladi; har qadamda emas).
    private bool _serviceTried;

    // Changed: avval yozilgan qoidalar drift'dan keyin qayta yozildi (istisno ro'yxati o'zgargani drift emas).
    public (RuleResult Result, bool Changed) Apply(IReadOnlyList<AllowedApp> allowed)
    {
        var key = string.Join('\u0001', allowed.Select(a => $"{a.Name}\u0002{a.Publisher}\u0002{a.Product}"));
        if (key != _allowKey) (_allowKey, _last) = (key, null);
        try { return ApplyRules(allowed); }
        catch (Exception e)
        {
            log?.Invoke($"dastur taqiqi qo'llanmadi: {e.Message}");
            return (RuleResult.Failed("applocker_unavailable"), false);
        }
    }

    private (RuleResult, bool) ApplyRules(IReadOnlyList<AllowedApp> allowed)
    {
        if (system.Build() < MinBuild) return (new RuleResult("unsupported", "os_version"), false);
        var journal = Load();
        var written = journal is { Written.Count: > 0 };
        if (system.SrpV2Rules()) return (RuleResult.Failed(system.DomainJoined() ? "domain_policy_conflict" : "existing_policy"), false);
        var files = written ? 0 : system.PolicyFiles();
        if (_last is { } cached && clock.MonotonicMs - _readAt < ReadMs)
        {
            if (cached.State != "applied" || Effective()) return (cached, false);
        }
        _last = null;

        var instances = ReadInstances();
        if (instances.Any(i => !Ours(i))) return (Remember(RuleResult.Failed("existing_policy")), false);
        // Jurnalsiz bizning yozuvlar (to'xtatilgan xizmatdan qolgan) — bizniki: jurnalga olinadi. Biz hali hech narsa yozmagan
        // bo'lsak, bizning yozuvsiz MDM fayllari begona siyosatniki.
        var adopt = !written && instances.Any(Ours);
        if (files > 0 && !adopt) return (Remember(RuleResult.Failed("existing_policy")), false);
        var (appx, fresh) = Later(Packages);
        // Bo'sh Appx kolleksiyasi standart foydalanuvchiga Start menyuni ham yopadi.
        if (appx.Count == 0) throw new InvalidOperationException("o'rnatilgan paketlar ro'yxati bo'sh: hech narsa yozilmadi");
        var want = AppLockerRules.Build(appx, allowed);
        var hash = AppLockerRules.HashOf(want);
        var drift = AppLockerRules.Collections.Select(c => c.InstanceId).Where(id => !Matches(instances, id, want[id])).ToList();
        var (start, running) = system.Service();
        if (drift.Count > 0 || adopt || start != AutoStart || !running)
        {
            // Jurnal va paketlar ro'yxati birinchi o'zgarishdan OLDIN diskka tushadi; avvalgi start turi bir marta.
            journal ??= new Journal { StartType = start };
            if (drift.Count > 0 || adopt) journal.Written = [.. AppLockerRules.Collections.Select(c => c.InstanceId)];
            Save(journal);
            if (fresh) SaveSnapshot(appx);
        }
        foreach (var id in drift)
            Later(() =>
            {
                system.Write(id, AppLockerRules.Encode(want[id]));
                return true;
            });
        if (start != AutoStart || !running) system.StartService();
        if (drift.Count > 0)
        {
            instances = ReadInstances();
            var missing = AppLockerRules.Collections.FirstOrDefault(c => !Matches(instances, c.InstanceId, want[c.InstanceId])).InstanceId;
            if (missing != null) Later<bool>(() => throw new InvalidOperationException($"{missing} yozuvi qayta o'qilganda yozilganiga teng emas"));
        }
        if (!Effective()) throw new InvalidOperationException("MDM siyosat fayllari yo'q yoki AppIDSvc ishlamayapti");
        journal ??= new Journal { StartType = start };
        var repaired = drift.Count > 0 && written && (journal.Want.Length == 0 || journal.Want == hash);
        if (journal.Want != hash)
        {
            journal.Want = hash;
            Save(journal);
        }
        return (Remember(RuleResult.Applied), repaired);
    }

    // Taqiqni vaqtincha olib turadi: qoidalar olib tashlanadi, jurnal (avvalgi start turi) va paketlar ro'yxati qoladi.
    public void Suspend()
    {
        _last = null;
        if (Load() is { } journal) Remove(journal);
    }

    // O'zimiz yozganini qaytaradi: qoidalar, keyin AppIDSvc start turi (best effort: xizmat xatosi jurnalda qoladi).
    // Qoidalar olib tashlanmasa jurnal va paketlar ro'yxati saqlanadi.
    public void Restore()
    {
        _last = null;
        if (Load() is not { } journal) return;
        Remove(journal);
        HelperFiles.Delete(snapshotPath);
        if (_serviceTried) return;
        try { system.RestoreService(journal.StartType); }
        catch (Exception e)
        {
            _serviceTried = true;
            log?.Invoke($"AppIDSvc start turi ({journal.StartType}) qaytarilmadi, jurnalda qoldi: {e.Message}");
            return;
        }
        HelperFiles.Delete(journalPath);
    }

    // `applocker-restore`: jurnal bo'lsa Restore; jurnalsiz ham bizning ParentID ostidagi yozuvlar bizniki va olib tashlanadi.
    public void RestoreAll()
    {
        if (Load() != null) Restore();
        else RemoveOurs();
    }

    // O'chirish (Go `RestoreVia`; bu yerda chaqiruvchi allaqachon SYSTEM): jurnal bo'lsa Restore; jurnalsiz MDM fayli bor
    // bo'lsa bizning yozuvlar olib tashlanadi; hech biri bo'lmasa bridge chaqirilmaydi.
    public void RestoreForUninstall()
    {
        if (Load() != null) Restore();
        else if (system.PolicyFiles() > 0) RemoveOurs();
    }

    private void Remove(Journal journal)
    {
        _last = null;
        if (journal.Written.Count == 0) return;
        RemoveOurs();
        journal.Written = [];
        Save(journal);
    }

    // Olib tashlanganini tekshiradi.
    private void RemoveOurs()
    {
        system.RemoveOurs();
        var instances = system.Instances();
        if (instances.Any(Ours)) throw new InvalidOperationException("AppLocker qoidalari olib tashlangandan keyin ham bor");
        // Bridge SYSTEM bo'lmagan jarayonga hech narsa ko'rsatmasligi mumkin: fayl qolgan bo'lsa olib tashlandi deb hisoblanmaydi.
        if (instances.Count == 0 && system.PolicyFiles() is var files && files > 0)
            throw new InvalidOperationException($"AppLocker qoidalari olib tashlangani tasdiqlanmadi: MDM katalogida {files} ta fayl qoldi");
    }

    private bool Effective() => system.PolicyFiles() > 0 && system.Service().Running;

    private RuleResult Remember(RuleResult result)
    {
        (_last, _readAt) = (result, clock.MonotonicMs);
        return result;
    }

    // Bridge (PowerShell) xatosi: har chaqiruvda qayta urinilmaydi, keyingisi 5 daqiqadan keyin.
    private T Later<T>(Func<T> call)
    {
        try { return call(); }
        catch
        {
            Remember(RuleResult.Failed("applocker_unavailable"));
            throw;
        }
    }

    private IReadOnlyList<AppLockerInstance> ReadInstances() => Later(system.Instances);

    private static bool Ours(AppLockerInstance i) => string.Equals(i.ParentId, AppLockerRules.ParentId, StringComparison.OrdinalIgnoreCase);

    private static bool Matches(IReadOnlyList<AppLockerInstance> instances, string id, string want) =>
        instances.FirstOrDefault(i => Ours(i) && string.Equals(i.InstanceId, id, StringComparison.OrdinalIgnoreCase) && i.Class == AppLockerRules.ClassOf(id))
            is { } found && AppLockerRules.Same(found.Policy, want);

    // Diskdagi ro'yxat yoki (fresh) hozir o'rnatilganlari: o'quvchi keyin o'rnatgan ilova ruxsat olmaydi.
    private (List<AppxPackage> Appx, bool Fresh) Packages()
    {
        if (HelperFiles.Read(snapshotPath) is not { } raw) return (AppLockerRules.Usable(system.Packages()), true);
        try
        {
            using var json = JsonDocument.Parse(raw);
            return (json.RootElement.EnumerateArray()
                .Select(p => new AppxPackage(p.GetProperty("Publisher").GetString()!, p.GetProperty("Name").GetString()!)).ToList(), false);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            throw new InvalidDataException("paketlar ro'yxati buzuq", e);
        }
    }

    private void SaveSnapshot(IReadOnlyList<AppxPackage> appx) => Write(snapshotPath, json =>
    {
        json.WriteStartArray();
        foreach (var p in appx)
        {
            json.WriteStartObject();
            json.WriteString("Publisher", p.Publisher);
            json.WriteString("Name", p.Name);
            json.WriteEndObject();
        }
        json.WriteEndArray();
    });

    // Yo'q: null. Buzuq jurnal "yo'q" deb o'qilmaydi.
    private Journal? Load()
    {
        if (HelperFiles.Read(journalPath) is not { } raw) return null;
        try
        {
            using var json = JsonDocument.Parse(raw);
            var journal = new Journal();
            foreach (var field in json.RootElement.EnumerateObject())
                switch (field.Name)
                {
                    case "startType": journal.StartType = field.Value.GetUInt32(); break;
                    case "written" when field.Value.ValueKind != JsonValueKind.Null:
                        journal.Written = field.Value.EnumerateArray().Select(v => v.GetString()!).ToList();
                        break;
                    case "want": journal.Want = field.Value.GetString() ?? ""; break;
                }
            return journal;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException)
        {
            throw new InvalidDataException("AppLocker jurnali buzuq", e);
        }
    }

    private void Save(Journal journal) => Write(journalPath, json =>
    {
        json.WriteStartObject();
        json.WriteNumber("startType", journal.StartType);
        if (journal.Written.Count > 0)
        {
            json.WriteStartArray("written");
            foreach (var id in journal.Written) json.WriteStringValue(id);
            json.WriteEndArray();
        }
        if (journal.Want.Length > 0) json.WriteString("want", journal.Want);
        json.WriteEndObject();
    });

    private static void Write(string path, Action<Utf8JsonWriter> body)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer)) body(json);
        HelperFiles.Write(path, buffer.ToArray());
    }
}

// Go `applocker.Async`: AppBlock ishini fonda bajaradi (PowerShell har chaqiruvda 2 daqiqagacha). Apply, Suspend va Restore
// darhol qaytadi: oxirgi tugagan ishning natijasi. Bitta oqimdan chaqiriladi (xizmat sikli); `Pump` tugagan ishni oladi.
public sealed class AsyncAppBlock(AppBlock block, IClock clock) : IAppBlock
{
    // Natija shuncha kutilsa `pending` o'rniga `failed/applocker_unavailable` (PowerShell osilib qolgan bo'lishi mumkin).
    private const long PendingMs = 5 * 60_000;

    private enum Op { None, Apply, Suspend, Restore }

    private Op _want, _runningOp;
    private IReadOnlyList<AllowedApp> _allowed = [], _runningAllowed = [];
    private Task<((RuleResult Result, bool Changed)? Applied, string? Error)>? _task;
    private bool _again, _changed;
    private RuleResult? _result;
    private string? _error;
    private long? _pendingSince;

    // To'xtashda kutish uchun.
    public Task Completion => (Task?)_task ?? Task.CompletedTask;

    public (RuleResult Result, bool Changed)? Apply(IReadOnlyList<AllowedApp> allowed)
    {
        // Ro'yxat o'zgargach eski natija rost emas: yangisi tekshirilguncha `applied` berilmaydi.
        if (!_allowed.SequenceEqual(allowed)) (_allowed, _result, _changed, _pendingSince) = ([.. allowed], null, false, null);
        Request(Op.Apply);
        if (_result is not { } result)
        {
            _pendingSince ??= clock.MonotonicMs;
            return clock.MonotonicMs - _pendingSince >= PendingMs ? (RuleResult.Failed("applocker_unavailable"), false) : null;
        }
        _pendingSince = null;
        var changed = _changed;
        _changed = false;
        return (result, changed);
    }

    public string? Suspend() => Plain(Op.Suspend);

    public string? Restore() => Plain(Op.Restore);

    private string? Plain(Op op)
    {
        Request(op);
        return _error;
    }

    // Tugagan ishning natijasini oladi; u ishlayotganda so'rov kelgan bo'lsa darhol yana boshlaydi.
    public void Pump()
    {
        if (_task is not { IsCompleted: true }) return;
        Harvest();
        if (_again) Start();
    }

    private void Request(Op op)
    {
        // Amal almashsa oldingi natija bekor: olib turishdan keyin eski `applied` rost emas.
        if (_want != op) (_want, _result, _changed, _error, _pendingSince) = (op, null, false, null, null);
        if (_task is { IsCompleted: false })
        {
            _again = true;
            return;
        }
        Harvest();
        Start();
    }

    private void Harvest()
    {
        if (_task is not { IsCompleted: true } task) return;
        _task = null;
        var (applied, error) = task.Result;
        // Ish paytida boshqa amal yoki ro'yxat so'ralgan bo'lsa bu natija eskirgan.
        if (_want != _runningOp || !_allowed.SequenceEqual(_runningAllowed)) return;
        if (applied is { } done) (_result, _changed) = (done.Result, _changed || done.Changed);
        else _error = error;
    }

    private void Start()
    {
        _again = false;
        var (op, allowed) = (_runningOp, _runningAllowed) = (_want, _allowed);
        _task = Task.Run<((RuleResult, bool)?, string?)>(() =>
        {
            try
            {
                if (op == Op.Apply) return (block.Apply(allowed), null);
                if (op == Op.Suspend) block.Suspend();
                else block.Restore();
                return (null, null);
            }
            catch (Exception e) { return (null, e.Message); }
        });
    }
}
