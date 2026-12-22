using System.Text.Json;

namespace NetSchool.Device.Helper;

// HKLM (64-bit). Read: string (REG_SZ), uint (REG_DWORD), boshqa tur bo'lsa boshqa CLR turi, yo'q bo'lsa null.
public interface IBrowserRegistry
{
    object? Read(string key, string name);
    IReadOnlyList<string> Names(string key);
    void Write(string key, string name, object value);
    void Delete(string key, string name);
    // Mavjud siyosat kalitlariga egasi va DACL'ni qo'yadi; biror kalit o'zgartirilgan bo'lsa true.
    bool Secure(IReadOnlyList<string> keys);
}

// Brauzer siyosatini jurnal bilan qo'llaydi. Jurnalda faqat o'zimiz yozgan qiymatlar (va yagona qiymatning avvalgi
// holati) turadi, shuning uchun boshqa mahsulotning ro'yxat yozuvi hech qachon o'chirilmaydi va ustiga yozilmaydi.
// Fayl bo'sh bo'lsa ham saqlanadi: "jurnal yo'q" = brauzerni hali hech qachon boshqarmaganmiz.
public sealed class BrowserJournal(IBrowserRegistry registry, string path)
{
    private sealed record Item(string Key, string Name, object? Previous, object Written, string Rule);

    public bool Exists => File.Exists(path);

    // Go helper egalikni oldi (yoki qoidalar qaytarildi): reyestrdagi qiymatlar endi bizniki emas. Qayta egallaganda
    // uning keshidan qabul qilinadi.
    public void Forget()
    {
        if (Exists) File.Delete(path);
    }

    // Go helper jurnalsiz yozgan qiymatlar (`written`: uning oxirgi siyosatidan reja) o'zimizniki deb qabul qilinadi:
    // aks holda ular "avvalgi holat" bo'lib qolib, siyosat o'chirilganda qaytarilardi.
    public void Adopt(IEnumerable<BrowserEntry> written)
    {
        var journal = Load();
        foreach (var entry in written)
            foreach (var name in BrowserPlan.ListKeys.Contains(entry.Key) ? registry.Names(entry.Key) : [entry.Name])
                if (entry.Data.Equals(registry.Read(entry.Key, name)))
                    journal.TryAdd((entry.Key, name), new(entry.Key, name, null, entry.Data, entry.Rule));
        Save(journal);
    }

    // Rejani qo'llaydi (bo'sh reja = hamma yozuvimizni qaytarish); o'zgargan qoidalar (saralangan).
    public List<string> Apply(IReadOnlyList<BrowserEntry> plan)
    {
        var journal = Load();
        var changed = new SortedSet<string>(StringComparer.Ordinal);
        var errors = new List<string>();
        void Try(string what, Action action)
        {
            try { action(); }
            catch (Exception e) { errors.Add($"{what}: {e.Message}"); }
        }
        var lists = plan.Where(e => BrowserPlan.ListKeys.Contains(e.Key)).ToList();
        var singles = plan.Where(e => !BrowserPlan.ListKeys.Contains(e.Key)).ToList();

        // 1. Endi kerak emaslari. Biz yozganidan keyin boshqa birov o'zgartirgan qiymatga tegilmaydi.
        foreach (var item in journal.Values.ToList())
        {
            var wanted = BrowserPlan.ListKeys.Contains(item.Key)
                ? lists.Any(e => e.Key == item.Key && e.Data.Equals(item.Written))
                : singles.Any(e => e.Key == item.Key && e.Name == item.Name);
            if (wanted) continue;
            Try($"{item.Key} [{item.Name}] qaytarilmadi", () =>
            {
                if (item.Written.Equals(registry.Read(item.Key, item.Name)))
                {
                    if (item.Previous == null) registry.Delete(item.Key, item.Name);
                    else registry.Write(item.Key, item.Name, item.Previous);
                    changed.Add(item.Rule);
                }
                journal.Remove((item.Key, item.Name));
            });
        }

        // 2. Yoziladiganlar. Ro'yxatda o'z raqamimiz yoki bo'sh raqam; bir xil begona yozuv yetarli.
        var writes = new List<(string Key, string Name, object Data, string Rule)>();
        foreach (var entry in lists)
            Try($"{entry.Key} o'qilmadi", () =>
            {
                var names = registry.Names(entry.Key);
                if (journal.Values.FirstOrDefault(i => i.Key == entry.Key && i.Written.Equals(entry.Data)) is { } ours)
                {
                    var current = registry.Read(entry.Key, ours.Name);
                    if (entry.Data.Equals(current)) return;
                    if (current == null)
                    {
                        writes.Add((entry.Key, ours.Name, entry.Data, entry.Rule));
                        return;
                    }
                    journal.Remove((entry.Key, ours.Name));
                }
                if (names.Any(n => !journal.ContainsKey((entry.Key, n)) && entry.Data.Equals(registry.Read(entry.Key, n)))) return;
                var number = 1;
                while (names.Contains(Text(number)) || journal.ContainsKey((entry.Key, Text(number)))) number++;
                journal[(entry.Key, Text(number))] = new(entry.Key, Text(number), null, entry.Data, entry.Rule);
                writes.Add((entry.Key, Text(number), entry.Data, entry.Rule));
            });
        foreach (var entry in singles)
            Try($"{entry.Key} [{entry.Name}] o'qilmadi", () =>
            {
                var current = registry.Read(entry.Key, entry.Name);
                if (journal.TryGetValue((entry.Key, entry.Name), out var item)) journal[(entry.Key, entry.Name)] = item with { Written = entry.Data, Rule = entry.Rule };
                // Boshqa turdagi qiymatni qaytarib bo'lmaydi: ustiga yozilmaydi.
                else if (current is not (null or string or uint)) throw new InvalidDataException("begona turdagi qiymat");
                else journal[(entry.Key, entry.Name)] = new(entry.Key, entry.Name, current, entry.Data, entry.Rule);
                if (!entry.Data.Equals(current)) writes.Add((entry.Key, entry.Name, entry.Data, entry.Rule));
            });

        // 3. Avval jurnal, keyin qiymatlar.
        Save(journal);
        void Write((string Key, string Name, object Data, string Rule) w) => Try($"{w.Key} [{w.Name}] yozilmadi", () =>
        {
            registry.Write(w.Key, w.Name, w.Data);
            changed.Add(w.Rule);
        });
        writes.ForEach(Write);
        // Huquq tuzatilsa qiymatlar qayta yoziladi: Chrome DACL o'zgarishini kuzatmaydi, qiymat yozilishini kuzatadi.
        var secured = false;
        // Siyosatimiz yo'q qurilmada boshqa mahsulot kalitlarining huquqiga tegilmaydi.
        if (plan.Count > 0) Try("siyosat kalitlari huquqi", () => secured = registry.Secure(BrowserPlan.PolicyKeys));
        if (secured)
            foreach (var item in journal.Values.Where(i => plan.Any(e => e.Key == i.Key && e.Data.Equals(i.Written))))
                Write((item.Key, item.Name, item.Written, item.Rule));

        // 4. Qaytib o'qish: `applied` faqat qiymat haqiqatan turganda.
        foreach (var entry in plan)
            Try($"{entry.Key} [{entry.Name}]", () =>
            {
                var found = BrowserPlan.ListKeys.Contains(entry.Key)
                    ? registry.Names(entry.Key).Any(n => entry.Data.Equals(registry.Read(entry.Key, n)))
                    : entry.Data.Equals(registry.Read(entry.Key, entry.Name));
                if (!found) throw new IOException("qaytib o'qilganda farq qildi");
            });
        if (errors.Count > 0) throw new PolicyException(string.Join("; ", errors.Distinct().Take(5)));
        return [.. changed];
    }

    // Hamma yozuvimizni qaytaradi (o'chirish vazifasi).
    public List<string> Restore() => Apply([]);

    // Ruxsat ro'yxatida bizniki bo'lmagan yozuv bor: bloklarimiz to'liq ishlashiga kafolat yo'q.
    public bool ForeignAllowlist()
    {
        var journal = Load();
        return BrowserPlan.ListKeys.Where(k => k.EndsWith(@"\URLAllowlist", StringComparison.Ordinal))
            .Any(key => registry.Names(key).Any(name => !journal.ContainsKey((key, name))));
    }

    private static string Text(int number) => number.ToString(System.Globalization.CultureInfo.InvariantCulture);

    // Qat'iy o'qish: buzilgan yoki bizniki bo'lmagan kalitli jurnal "yo'q" deb o'qilmaydi va o'zgartirilmaydi.
    private Dictionary<(string, string), Item> Load()
    {
        try
        {
            var journal = new Dictionary<(string, string), Item>();
            if (HelperFiles.Read(path) is not { } raw) return journal;
            using var json = JsonDocument.Parse(raw);
            foreach (var element in json.RootElement.EnumerateArray())
            {
                static object? Value(JsonElement value) => value.ValueKind switch
                {
                    JsonValueKind.Null => null,
                    JsonValueKind.String => value.GetString(),
                    _ => value.GetUInt32(),
                };
                var item = new Item(element.GetProperty("key").GetString() ?? "", element.GetProperty("name").GetString() ?? "",
                    Value(element.GetProperty("previous")), Value(element.GetProperty("written")) ?? throw new InvalidDataException("written yo'q"),
                    element.GetProperty("rule").GetString() ?? "");
                if (!BrowserPlan.Owns(item.Key, item.Name)) throw new InvalidDataException("begona kalit");
                journal[(item.Key, item.Name)] = item;
            }
            return journal;
        }
        catch (Exception e) when (e is JsonException or InvalidDataException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new PolicyException($"brauzer jurnali o'qilmadi: {e.Message}", e);
        }
    }

    private void Save(Dictionary<(string, string), Item> journal)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartArray();
            foreach (var item in journal.Values)
            {
                void Value(string name, object? value)
                {
                    if (value is string text) json.WriteString(name, text);
                    else if (value is uint number) json.WriteNumber(name, number);
                    else json.WriteNull(name);
                }
                json.WriteStartObject();
                json.WriteString("key", item.Key);
                json.WriteString("name", item.Name);
                Value("previous", item.Previous);
                Value("written", item.Written);
                json.WriteString("rule", item.Rule);
                json.WriteEndObject();
            }
            json.WriteEndArray();
        }
        HelperFiles.Write(path, buffer.ToArray());
    }
}

// Brauzer siyosati va uning receipt qoidalari (Go `PolicyAgent` ning brauzer qismi). Bitta oqim (helper sikli).
public sealed class BrowserPolicy(BrowserJournal journal, string manifestPath, string hostExe, Action prepareManifestDir,
    Func<uint, IReadOnlyList<string>> unmanaged, IClock clock, Action<string>? log = null)
{
    // Boshqa brauzerni aniqlash (jarayonlar snapshot'i) shundan tez-tez emas.
    private const long DetectMs = 10_000;

    private bool _failed, _foreignAllow;
    private string? _manifestError;
    private (uint Session, long At, RuleResult Result)? _only;

    // Jurnal hali yaratilmagan: diskdagi kesh Go yozuvlarining yagona manbasi, ustiga yozilmaydi.
    public bool Pending => !journal.Exists;

    // `legacy`: agent ishga tushganda diskda bo'lgan siyosat keshi. Jurnal yo'q bo'lsa uning qiymatlari Go helper yozgani
    // deb qabul qilinadi; kesh aniq yo'q bo'lsa (toza o'rnatish) bo'sh jurnal yaratiladi. `unread`: kesh bor, lekin
    // o'qilmadi — jurnal yaratilmaydi, keyingi urinishda qabul qilinadi.
    public void TakeOver(HelperPolicy? legacy, bool unread = false)
    {
        if (!Pending) return;
        if (unread) throw new IOException("eski siyosat keshi o'qilmaguncha brauzer jurnali yaratilmaydi");
        journal.Adopt(legacy == null ? [] : [.. BrowserPlan.Build(legacy, manifestPath), .. BrowserPlan.Build(legacy with { Lesson = null }, manifestPath)]);
    }

    public List<string> Apply(HelperPolicy policy, HelperPolicy? legacy, bool unread = false)
    {
        try
        {
            TakeOver(legacy, unread);
            var plan = BrowserPlan.Build(policy, manifestPath);
            string? manifestError = null;
            if (policy.Browser.Managed)
                try { WriteManifest(policy); }
                catch (Exception e)
                {
                    // Cheklovlar baribir qo'llanadi; yozib bo'lmagan (ehtimol ishonchsiz) manifestga host ro'yxatga olinmaydi.
                    manifestError = e.Message;
                    plan.RemoveAll(entry => manifestPath.Equals(entry.Data));
                }
            if (manifestError != null && manifestError != _manifestError) log?.Invoke($"native host manifesti yozilmadi: {manifestError}");
            _manifestError = manifestError;
            var changed = journal.Apply(plan);
            (_foreignAllow, _failed) = (journal.ForeignAllowlist(), false);
            return changed;
        }
        catch
        {
            _failed = true;
            throw;
        }
    }

    private void WriteManifest(HelperPolicy policy)
    {
        prepareManifestDir();
        var manifest = BrowserPlan.HostManifest(hostExe, policy.ChromeId, policy.EdgeId);
        if (HelperFiles.Read(manifestPath) is { } old && old.AsSpan().SequenceEqual(manifest)) return;
        HelperFiles.Write(manifestPath, manifest);
    }

    private RuleResult Written => _failed ? new("failed", "apply_failed") : RuleResult.Applied;

    // `web.blocked` va `web.lesson` natijasi.
    public RuleResult Web => _failed || !_foreignAllow ? Written : new("failed", "existing_policy");

    public Dictionary<string, RuleResult> Rules(HelperPolicy policy, uint? session)
    {
        var rules = new Dictionary<string, RuleResult>(StringComparer.Ordinal);
        if (policy.Browser.Managed)
        {
            rules["browser.managed"] = _failed || _manifestError != null ? new("failed", "apply_failed")
                : policy.ChromeId == null || policy.EdgeId == null ? new("failed", "extension_unpublished") : RuleResult.Applied;
            rules["browser.onlyManaged"] = OnlyManaged(session);
        }
        if (policy.Blocked.Count > 0) rules["web.blocked"] = Web;
        if (policy.Browser.Incognito == "disabled") rules["browser.incognito"] = Written;
        if (policy.Browser.DevTools == "disabled") rules["browser.devTools"] = Written;
        return rules;
    }

    private RuleResult OnlyManaged(uint? session)
    {
        if (session is not { } id) return RuleResult.Applied;
        var now = clock.UptimeMs;
        if (_only is { } last && last.Session == id && now - last.At < DetectMs) return last.Result;
        RuleResult result;
        try { result = unmanaged(id).Count > 0 ? new("failed", "unmanaged_browser") : RuleResult.Applied; }
        catch (Exception e)
        {
            log?.Invoke($"boshqa brauzerlar aniqlanmadi: {e.Message}");
            result = new("failed", "detect_failed");
        }
        _only = (id, now, result);
        return result;
    }
}
