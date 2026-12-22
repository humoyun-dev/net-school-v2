using System.Text;
using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Xotiradagi HKLM (kalit -> nom -> qiymat: string yoki uint).
internal sealed class FakeBrowserRegistry : IBrowserRegistry
{
    private readonly SortedDictionary<string, SortedDictionary<string, object>> _values = new(StringComparer.OrdinalIgnoreCase);
    public Func<string, bool> Drop = _ => false;
    public Func<string, bool> Fail = _ => false;
    public bool FixAcl;
    public int Writes;

    public object? Read(string key, string name) => _values.TryGetValue(key, out var found) && found.TryGetValue(name, out var value) ? value : null;
    public IReadOnlyList<string> Names(string key) => _values.TryGetValue(key, out var found) ? [.. found.Keys] : [];

    public void Write(string key, string name, object value)
    {
        if (Fail(key)) throw new IOException("kirish rad etildi");
        Writes++;
        if (Drop(key)) return;
        if (!_values.TryGetValue(key, out var found)) _values[key] = found = new(StringComparer.OrdinalIgnoreCase);
        found[name] = value;
    }

    public void Delete(string key, string name)
    {
        if (Fail(key)) throw new IOException("kirish rad etildi");
        if (_values.TryGetValue(key, out var found)) found.Remove(name);
    }

    public bool Secure(IReadOnlyList<string> keys)
    {
        var fix = FixAcl;
        FixAcl = false;
        return fix;
    }

    public string Dump() => string.Join('\n', _values.SelectMany(k => k.Value.Select(v => $"{k.Key}|{v.Key}={v.Value.GetType().Name}:{v.Value}")));
}

// Task 15 (D08): HKLM brauzer siyosati. Vektorlar Go `browser/plan_test.go`, `apply_test.go`, `detect_test.go` va `nativehost/verify_test.go`.
internal static class BrowserChecks
{
    private const string ChromeId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", EdgeId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    private const string Manifest = @"C:\ProgramData\NetSchool\browser\uz.netschool.web.json";
    private const string HostExe = @"C:\Program Files\NetSchool\Student\Service\NetSchool.Service.exe";
    private const string Chrome = BrowserPlan.ChromePolicies, Edge = BrowserPlan.EdgePolicies;
    private const string Forcelist = Chrome + @"\ExtensionInstallForcelist", Blocklist = Chrome + @"\URLBlocklist", Allowlist = Chrome + @"\URLAllowlist";
    private const string Host = BrowserPlan.ChromeHosts + @"\" + BrowserPlan.HostName;
    private const string LessonId = "7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a";
    private static readonly string HA = new('a', 64), HL = new('c', 64);

    public static void Run()
    {
        Parsing();
        Plan();
        Table();
        Journal();
        Takeover();
        Processes();
        Agent();
    }

    private static string List(string[] items) => JsonSerializer.Serialize(items, JsonSerializerOptions.Web);

    private static string Json(bool managed = false, string incognito = "allowed", string devTools = "allowed", string? chrome = null, string? edge = null,
        string[]? blocked = null, string lesson = "null", string? hash = null, string os = "{}") =>
        $$$$$"""{"baseline":{"revision":{"org":1,"site":0},"hash":"{{{{{hash ?? HA}}}}}","document":{"web":{"blocked":{{{{{List(blocked ?? [])}}}}}},"browser":{"managed":{{{{{(managed ? "true" : "false")}}}}},"incognito":"{{{{{incognito}}}}}","devTools":"{{{{{devTools}}}}}"},"os":{{{{{os}}}}}}},"extensions":{"chrome":{{{{{JsonSerializer.Serialize(chrome)}}}}},"edge":{{{{{JsonSerializer.Serialize(edge)}}}}}},"appBlockSuspension":null,"lesson":{{{{{lesson}}}}}}""";

    private static string Lesson(string mode, string[] patterns, int version = 1) =>
        $$$$$"""{"lessonId":"{{{{{LessonId}}}}}","version":{{{{{version}}}}},"hash":"{{{{{HL}}}}}","document":{"schemaVersion":1,"web":{"mode":"{{{{{mode}}}}}","patterns":{{{{{List(patterns)}}}}}}},"leaseSeconds":120}""";

    private static HelperPolicy Parse(string json) => HelperPolicy.Parse(Encoding.UTF8.GetBytes(json));
    private static List<BrowserEntry> Build(string json, string manifest = Manifest) => BrowserPlan.Build(Parse(json), manifest);
    private static object? Find(List<BrowserEntry> plan, string key, string name) => plan.FirstOrDefault(e => e.Key == key && e.Name == name)?.Data;
    private static string ListOf(List<BrowserEntry> plan, string key) =>
        string.Join(' ', plan.Where(e => e.Key == key).OrderBy(e => int.Parse(e.Name)).Select(e => (string)e.Data));
    private static string Values(FakeBrowserRegistry registry, string key) => string.Join(' ', registry.Names(key).Select(n => $"{n}={registry.Read(key, n)}"));

    private static void Parsing()
    {
        var parsed = Parse(Json(true, "disabled", "allowed", ChromeId, null, ["bad.com", "*.x.uz/a"], Lesson("blocklist", ["games.io"])));
        Check.True(parsed.Browser == new BrowserRules(true, "disabled", "allowed") && parsed.ChromeId == ChromeId && parsed.EdgeId == null &&
            parsed.Blocked.SequenceEqual(["bad.com", "*.x.uz/a"]) && parsed.Lesson is { Mode: "blocklist", Version: 1, LeaseSeconds: 120 } && !parsed.LessonDropped,
            "siyosatning brauzer, veb va dars qismi o'qiladi");
        foreach (var (bad, what) in new[]
        {
            (Json(chrome: "zz"), "extension ID"), (Json(chrome: ChromeId + "\\x"), "extension ID yo'l"), (Json(incognito: "maybe"), "incognito"),
            (Json(blocked: ["http://x.com"]), "sxema"), (Json(blocked: ["x.com:80"]), "port"), (Json(blocked: ["a b"]), "bo'shliq"),
            (Json(blocked: ["x.com\ny"]), "qator uzilishi"), (Json(blocked: [new string('a', 301)]), "uzun"),
            (Json(blocked: [.. Enumerable.Range(0, 1001).Select(i => $"a{i}.com")]), "1000 dan ko'p"),
            (Json().Replace("\"browser\"", "\"x\""), "browser yo'q"), (Json().Replace("\"web\"", "\"x\""), "web yo'q"),
        })
            Check.Throws<InvalidDataException>(() => Parse(bad), "yaroqsiz siyosat rad etiladi: " + what);
        foreach (var bad in new[] { Lesson("all", []), Lesson("allowlist", ["*"]), Lesson("off", []).Replace("120", "0"), Lesson("off", []).Replace(LessonId, "x") })
            Check.True(Parse(Json(lesson: bad)) is { Lesson: null, LessonDropped: true }, "yaroqsiz dars faqat o'zi tashlanadi");
    }

    private static void Plan()
    {
        var plan = Build(Json(true, "disabled", "disabled", ChromeId, EdgeId));
        foreach (var (key, name, data, rule) in new (string, string, object, string)[]
        {
            (Forcelist, "1", ChromeId + ";" + BrowserPlan.ChromeUpdateUrl, "browser.managed"),
            (Edge + @"\ExtensionInstallForcelist", "1", EdgeId + ";" + BrowserPlan.EdgeUpdateUrl, "browser.managed"),
            (Chrome + @"\ExtensionInstallBlocklist", "1", "*", "browser.managed"), (Edge + @"\ExtensionInstallBlocklist", "1", "*", "browser.managed"),
            (Chrome, "BrowserGuestModeEnabled", 0u, "browser.managed"), (Edge, "BrowserAddPersonEnabled", 0u, "browser.managed"),
            (Chrome, "NativeMessagingUserLevelHosts", 0u, "browser.managed"),
            (Host, "", Manifest, "browser.managed"), (BrowserPlan.EdgeHosts + @"\" + BrowserPlan.HostName, "", Manifest, "browser.managed"),
            (Chrome, "IncognitoModeAvailability", 1u, "browser.incognito"), (Edge, "InPrivateModeAvailability", 1u, "browser.incognito"),
            (Chrome, "DeveloperToolsAvailability", 2u, "browser.devTools"), (Edge, "DeveloperToolsAvailability", 2u, "browser.devTools"),
        })
        {
            var entry = plan.SingleOrDefault(e => e.Key == key && e.Name == name);
            Check.True(entry != null && entry.Data.Equals(data) && entry.Rule == rule, $"reja: {key} [{name}]");
        }
        Check.Eq(Build(Json(false, "disabled", "disabled", ChromeId, EdgeId)).Count, 4, "managed=false: faqat incognito va devtools");
        Check.Eq(Build(Json(false)).Count, 0, "hammasi ochiq: reja bo'sh");
        var edgeOnly = Build(Json(true, edge: EdgeId));
        Check.True(Find(edgeOnly, Forcelist, "1") == null && Find(edgeOnly, Edge + @"\ExtensionInstallForcelist", "1") != null, "ID'siz brauzer forcelist'ga yozilmaydi");

        var manifest = Encoding.UTF8.GetString(BrowserPlan.HostManifest(HostExe, ChromeId, null));
        Check.Eq(manifest, $$$"""{"name":"uz.netschool.web","description":"NetSchool web policy host","path":"C:\\Program Files\\NetSchool\\Student\\Service\\NetSchool.Service.exe","type":"stdio","allowed_origins":["chrome-extension://{{{ChromeId}}}/"]}""",
            "host manifest deterministik, faqat ID'si bor brauzer");
        Check.Eq(string.Join(' ', BrowserPlan.Origins(Encoding.UTF8.GetBytes(manifest))), $"chrome-extension://{ChromeId}/", "manifestdan origin'lar o'qiladi");

        foreach (var (input, want) in new[] { ("youtube.com", ".youtube.com"), ("*.youtube.com", "youtube.com"), ("example.com/a/b", ".example.com/a/b"), ("*.example.com/a/b", "example.com/a/b") })
            Check.Eq(BrowserPlan.ChromeFilter(input), want, "Chrome filtri: " + input);

        var blocked = new[] { "bad.com", "*.tiktok.com/x" };
        foreach (var policies in new[] { Chrome, Edge })
        {
            var list = Build(Json(blocked: blocked));
            Check.True(ListOf(list, policies + @"\URLBlocklist") == ".bad.com tiktok.com/x" && ListOf(list, policies + @"\URLAllowlist") == "", "bazaviy blocklist");
        }
        var merged = Build(Json(blocked: blocked, lesson: Lesson("blocklist", ["bad.com", "games.io", "*.tiktok.com/x"])));
        Check.True(ListOf(merged, Blocklist) == ".bad.com tiktok.com/x .games.io" && merged.Single(e => e.Key == Blocklist && e.Name == "3").Rule == "web.lesson" &&
            merged.Single(e => e.Key == Blocklist && e.Name == "1").Rule == "web.blocked", "dars blocklist'i takrorsiz qo'shiladi");
        Check.Eq(Build(Json(lesson: Lesson("off", ["x.com"]))).Count, 0, "off darsi hech narsa yozmaydi");

        var allow = Build(Json(blocked: ["*.bad.com", "private.edu.uz/admin"], lesson: Lesson("allowlist",
            ["*.edu.uz", "*.good.com", "other.com", "www.bad.com", "*.x.bad.com/y", "private.edu.uz/admin/sub", "private.edu.uz/admin", "bad.com"])));
        foreach (var policies in new[] { Chrome, Edge })
            Check.True(ListOf(allow, policies + @"\URLBlocklist") == "* bad.com .private.edu.uz/admin" &&
                ListOf(allow, policies + @"\URLAllowlist") == "edu.uz good.com .other.com", "allow-only: hammasi yopiq, baza bloki ochilmaydi");
        Check.True(allow.Single(e => e.Key == Blocklist && e.Name == "1").Rule == "web.lesson" && allow.Single(e => e.Key == Blocklist && e.Name == "2").Rule == "web.blocked" &&
            allow.Single(e => e.Key == Allowlist && e.Name == "1").Rule == "web.lesson", "qoida kalitlari");
        var empty = Build(Json(lesson: Lesson("allowlist", [])));
        Check.True(ListOf(empty, Blocklist) == "*" && ListOf(empty, Allowlist) == "", "bo'sh allowlist: hamma narsa bloklanadi");
    }

    // Chromium FilterTakesPrecedence jadvali (Go `TestLessonAllowNeverBeatsBaselineBlock`).
    private static void Table()
    {
        foreach (var (block, allow, keep) in new (string, string, bool)[]
        {
            ("*.h.com/admin", "h.com", false), ("*.h.com/admin", "h.com/ad", false), ("*.h.com/admin", "x.h.com", false), ("*.h.com/admin", "h.com/admin", false),
            ("*.h.com", "h.com", false), ("*.h.com", "x.h.com/a", false), ("*.google.com", "mail.google.com", false), ("*.h.com/admin", "x.h.com/other", true),
            ("*.h.com/admin", "*.x.h.com", false), ("*.mail.google.com", "*.google.com", true), ("*.h.com", "*.h.com", false), ("*.h.com/admin", "*.h.com/admin/x", false),
            ("*.h.com/admin", "*.h.com", true), ("h.com", "*.h.com", true), ("mail.google.com", "*.google.com", true), ("h.com", "*.h.com/x", true),
            ("h.com", "h.com", false), ("h.com/admin", "h.com/admin/x", false), ("h.com/admin", "h.com/administrator", false), ("h.com/admin", "h.com", true),
            ("h.com/admin", "h.com/docs", true), ("h.com", "x.h.com", true), ("bad.com", "good.com", true),
        })
            Check.Eq(Build(Json(blocked: [block], lesson: Lesson("allowlist", [allow]))).Any(e => e.Key == Allowlist), keep, $"blok {block} / allow {allow}");
    }

    private sealed class Store : IDisposable
    {
        public readonly string Dir = Directory.CreateTempSubdirectory("browser-").FullName;
        public readonly FakeBrowserRegistry Registry = new();
        public string File => Path.Combine(Dir, "browser-journal.json");
        public BrowserJournal Journal => new(Registry, File);
        public void Dispose() => Directory.Delete(Dir, true);
    }

    private static void Journal()
    {
        var managed = Build(Json(true, "disabled", "allowed", ChromeId, EdgeId, ["bad.com"]));
        var nothing = Build(Json());
        using (var store = new Store())
        {
            Check.Eq(string.Join(',', store.Journal.Apply(managed)), "browser.incognito,browser.managed,web.blocked", "o'zgargan qoidalar");
            Check.Eq(store.Registry.Read(Chrome, "IncognitoModeAvailability"), 1u, "qiymat yozildi");
            var writes = store.Registry.Writes;
            Check.True(store.Journal.Apply(managed).Count == 0 && store.Registry.Writes == writes, "o'zgarishsiz qayta qo'llash yozmaydi");
            store.Registry.Delete(Chrome, "IncognitoModeAvailability");
            Check.Eq(string.Join(',', store.Journal.Apply(managed)), "browser.incognito", "drift tuzatiladi");
            store.Registry.Delete(Blocklist, "1");
            Check.Eq(string.Join(',', store.Journal.Apply(managed)), "web.blocked", "ro'yxat drift'i tuzatiladi");
            store.Registry.FixAcl = true;
            writes = store.Registry.Writes;
            Check.True(store.Journal.Apply(managed).Count == 3 && store.Registry.Writes > writes, "DACL tuzatilsa qiymatlar qayta yoziladi");
            store.Journal.Restore();
            Check.Eq(store.Registry.Dump(), "", "tiklash hamma yozuvimizni olib tashlaydi");
            store.Registry.FixAcl = true;
            store.Journal.Apply([]);
            Check.True(store.Registry.FixAcl, "brauzer siyosati yo'q: kalit huquqlariga tegilmaydi");
        }

        // Boshqa mahsulot yozuvlari: hech qachon o'chirilmaydi va ustiga yozilmaydi.
        using (var store = new Store())
        {
            var other = new (string Key, string Name, object Data)[]
            {
                (Forcelist, "1", "cccccccccccccccccccccccccccccccc;https://example.org/crx"), (Blocklist, "1", "other.example"),
                (Chrome, "HomepageLocation", "https://school.uz"), (Chrome, "IncognitoModeAvailability", 0u),
                (BrowserPlan.ChromeHosts + @"\com.other.app", "", @"C:\Program Files\Other\host.json"),
                (Chrome + @"\ExtensionInstallBlocklist", "1", "*"),
            };
            foreach (var (key, name, data) in other) store.Registry.Write(key, name, data);
            var before = store.Registry.Dump();
            store.Journal.Apply(managed);
            Check.Eq(Values(store.Registry, Forcelist), $"1=cccccccccccccccccccccccccccccccc;https://example.org/crx 2={ChromeId};{BrowserPlan.ChromeUpdateUrl}",
                "forcelist'da bizniki bo'sh raqamga yoziladi");
            Check.Eq(Values(store.Registry, Blocklist), "1=other.example 2=.bad.com", "begona blok yozuvi qoladi");
            Check.Eq(Values(store.Registry, Chrome + @"\ExtensionInstallBlocklist"), "1=*", "bir xil begona yozuv takrorlanmaydi");
            Check.Eq(store.Registry.Read(Chrome, "IncognitoModeAvailability"), 1u, "yagona qiymat maktab siyosati bo'yicha");
            store.Journal.Apply(nothing);
            Check.Eq(store.Registry.Dump(), before, "siyosat o'chsa: avvalgi holat (begona yozuvlar va eski qiymat) aynan qaytadi");
        }

        // Biz yozgandan keyin boshqa birov o'zgartirgan qiymat: o'chirilmaydi.
        using (var store = new Store())
        {
            store.Journal.Apply(managed);
            store.Registry.Write(Blocklist, "1", "theirs.example");
            store.Registry.Write(Chrome, "IncognitoModeAvailability", 2u);
            store.Journal.Apply(nothing);
            Check.True(Values(store.Registry, Blocklist) == "1=theirs.example" && store.Registry.Read(Chrome, "IncognitoModeAvailability") is 2u,
                "o'zgartirilgan qiymatga tegilmaydi");
        }

        using (var store = new Store())
        {
            store.Registry.Write(Allowlist, "3", "open.example");
            store.Journal.Apply(managed);
            var journal = store.Journal;
            Check.True(journal.ForeignAllowlist() && Values(store.Registry, Allowlist) == "3=open.example", "begona URLAllowlist qoladi va bildiriladi");
        }

        // Jurnal yozuvdan oldin: yozuv o'rtasida yiqilsa ham tiklanadi.
        using (var store = new Store())
        {
            store.Registry.Fail = key => key == Blocklist;
            Check.Throws<PolicyException>(() => store.Journal.Apply(managed), "yozilmagan qiymat xato beradi");
            Check.True(store.Registry.Read(Chrome, "IncognitoModeAvailability") is 1u, "qolgan qiymatlar yoziladi");
            store.Registry.Fail = _ => false;
            store.Journal.Restore();
            Check.Eq(store.Registry.Dump(), "", "yarim qo'llanish to'liq tiklanadi");
        }

        using (var store = new Store())
        {
            store.Registry.Drop = key => key.EndsWith("URLBlocklist", StringComparison.Ordinal);
            Check.Throws<PolicyException>(() => store.Journal.Apply(managed), "jimgina yutilgan yozuv qaytib o'qishda topiladi");
        }

        using (var store = new Store())
        {
            foreach (var broken in new[] { "{", """[{"key":"SYSTEM\\x","name":"a","written":{"dword":1},"rule":"web.blocked"}]""" })
            {
                File.WriteAllText(store.File, broken);
                Check.Throws<PolicyException>(() => store.Journal.Apply(managed), "buzilgan yoki begona kalitli jurnal rad etiladi");
                Check.True(store.Registry.Writes == 0 && File.ReadAllText(store.File) == broken, "buzilgan jurnal o'zgartirilmaydi");
            }
        }

        using (var store = new Store())
        {
            store.Registry.Write(Chrome, "IncognitoModeAvailability", new byte[] { 1 });
            Check.Throws<PolicyException>(() => store.Journal.Apply(managed), "qaytarib bo'lmaydigan turdagi qiymat ustiga yozilmaydi");
            Check.True(store.Registry.Read(Chrome, "IncognitoModeAvailability") is byte[], "begona tur qoladi");
        }
    }

    // Go helper jurnalsiz yozgan holatdan o'tish: apply -> unmanage da bizniki qolmaydi, begonasi qoladi.
    private static void Takeover()
    {
        var old = Parse(Json(true, "disabled", "disabled", ChromeId, EdgeId, ["bad.com"], Lesson("allowlist", ["good.com"])));
        var now = Parse(Json(true, "disabled", "disabled", ChromeId, EdgeId, ["new.com"]));
        var off = Parse(Json());
        void Leftover(FakeBrowserRegistry registry, string manifest)
        {
            foreach (var entry in BrowserPlan.Build(old, manifest)) registry.Write(entry.Key, entry.Name, entry.Data);
        }
        void Foreign(FakeBrowserRegistry registry)
        {
            registry.Write(Chrome, "HomepageLocation", "https://school.uz");
            registry.Write(Forcelist, "9", "cccccccccccccccccccccccccccccccc;https://example.org/crx");
            registry.Write(BrowserPlan.ChromeHosts + @"\com.other.app", "", "x");
        }
        foreach (var next in new[] { now, off })
        {
            using var store = new Store();
            var manifest = Path.Combine(store.Dir, "host.json");
            Leftover(store.Registry, manifest);
            Foreign(store.Registry);
            var expected = new FakeBrowserRegistry();
            Foreign(expected);
            var browser = new BrowserPolicy(store.Journal, manifest, HostExe, () => { }, _ => [], new FakeClock());
            browser.Apply(next, old);
            if (next == now)
            {
                Check.True(!store.Registry.Dump().Contains("good.com", StringComparison.Ordinal) && Values(store.Registry, Blocklist) == "1=.new.com",
                    "Go qoldirgan dars va eski blok yozuvlari olib tashlanadi");
                browser.Apply(off, old);
            }
            Check.Eq(store.Registry.Dump(), expected.Dump(), "o'tishdan keyin bizniki qolmaydi, begonalari butun");
        }

        // Go keshisiz (toza o'rnatish) bir xil begona qiymat o'zimizniki deb olinmaydi.
        using (var store = new Store())
        {
            store.Registry.Write(Chrome, "IncognitoModeAvailability", 1u);
            store.Registry.Write(Blocklist, "1", ".bad.com");
            var before = store.Registry.Dump();
            var clock = new FakeClock();
            var browser = new BrowserPolicy(store.Journal, Path.Combine(store.Dir, "host.json"), HostExe, () => { }, _ => [], clock);
            browser.Apply(Parse(Json(incognito: "disabled", blocked: ["bad.com"])), null);
            browser.Apply(off, null);
            Check.Eq(store.Registry.Dump(), before, "oldindan bor bir xil qiymat siyosat o'chganda qoladi");
        }

        // Jurnal bor bo'lsa (o'zimiz boshqarganmiz) kesh qayta "egallanmaydi".
        using (var store = new Store())
        {
            store.Journal.Apply([]);
            store.Registry.Write(Blocklist, "1", ".bad.com");
            var browser = new BrowserPolicy(store.Journal, Path.Combine(store.Dir, "host.json"), HostExe, () => { }, _ => [], new FakeClock());
            browser.Apply(off, Parse(Json(blocked: ["bad.com"])));
            Check.Eq(Values(store.Registry, Blocklist), "1=.bad.com", "jurnaldan keyin paydo bo'lgan yozuv begona");
        }
    }

    private static ProcInfo P(uint pid, uint parent, string image, long created, uint session = 2, bool stale = false) =>
        new(pid, parent, session, ProcDecision.Normalize(image), created, stale);

    private static void Processes()
    {
        string[] programFiles = [@"c:\program files", @"c:\program files (x86)"];
        Check.Eq(string.Join(' ', BrowserProcesses.Unmanaged([
            @"c:\program files\mozilla firefox\firefox.exe", @"c:\users\s\appdata\local\yandex\yandexbrowser\application\browser.exe",
            @"c:\program files\google\chrome\application\chrome.exe", @"c:\program files\mozilla firefox\firefox.exe", @"c:\windows\explorer.exe",
        ], programFiles)), "browser.exe firefox.exe", "boshqarilmaydigan brauzerlar");
        Check.Eq(string.Join(' ', BrowserProcesses.Unmanaged([
            @"c:\users\s\downloads\chromium\chrome.exe", @"c:\program files (x86)\microsoft\edge\application\msedge.exe",
            @"c:\program files\google\chrome\application\chrome.exe", @"c:\program files evil\chrome.exe",
        ], programFiles)), "chrome.exe", "Program Files tashqarisidagi chrome boshqarilmaydi");

        const string chrome = @"C:\Program Files\Google\Chrome\Application\chrome.exe", edge = @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
        const string system32 = @"C:\Windows\System32", cmd = system32 + @"\cmd.exe", explorer = @"C:\Windows\explorer.exe";
        var processes = new[]
        {
            P(10, 1, explorer, 100), P(20, 10, chrome, 200), P(30, 10, edge, 200),
            P(21, 20, HostExe, 300), P(22, 20, cmd, 300), P(23, 22, HostExe, 310), P(31, 30, HostExe, 300),
            P(40, 10, cmd, 300), P(41, 40, HostExe, 310), P(42, 10, HostExe, 300), P(50, 20, @"C:\Users\s\evil.exe", 300),
            P(60, 10, @"C:\Users\s\Downloads\chrome.exe", 200), P(61, 60, HostExe, 300), P(70, 22, cmd, 320), P(71, 70, HostExe, 330),
            P(80, 20, HostExe, 300, session: 3), P(81, 20, HostExe, 300, stale: true), P(90, 91, HostExe, 100), P(91, 1, chrome, 500),
            P(92, 20, @"C:\Users\s\cmd.exe", 300), P(93, 92, HostExe, 310), P(95, 999, HostExe, 300), P(96, 20, HostExe, 0),
            P(97, 20, @"C:\Windows\SysWOW64\cmd.exe", 300), P(98, 97, HostExe, 310),
        }.ToDictionary(p => p.Pid);
        string? Browser(uint pid) => BrowserProcesses.Host(processes, pid, 2, HostExe, system32, programFiles);
        Check.Eq(Browser(21), "chrome", "Chrome to'g'ridan-to'g'ri ochgan");
        Check.Eq(Browser(23), "chrome", "Chrome cmd.exe orqali ochgan");
        Check.Eq(Browser(98), "chrome", "32-bit Chrome SysWOW64 cmd.exe orqali ochgan");
        Check.Eq(Browser(31), "edge", "Edge ochgan");
        foreach (var (pid, what) in new (uint, string)[]
        {
            (41, "o'quvchi cmd oynasidan"), (42, "explorer'dan"), (50, "begona exe"), (61, "Downloads'dagi chrome"), (71, "ikki qavat cmd"),
            (80, "boshqa sessiya"), (81, "eskirgan ota PID"), (90, "PID qayta berilgan ota"), (93, "soxta cmd.exe"), (95, "ota yo'q"),
            (96, "yaratilish vaqti noma'lum"), (999, "jarayon yo'q"), (20, "brauzerning o'zi"),
        })
            Check.True(Browser(pid) == null, "quvur mijozi rad etiladi: " + what);
    }

    private static JsonElement Last(OsChecks.FakePolicyHub hub, string layer)
    {
        var body = hub.Receipts.Last(r => r.Contains($"\"layer\":\"{layer}\"", StringComparison.Ordinal));
        using var json = JsonDocument.Parse(body);
        return json.RootElement.Clone();
    }

    private static string Rules(OsChecks.FakePolicyHub hub, string layer = "baseline") => string.Join(' ', Last(hub, layer).GetProperty("rules").EnumerateObject()
        .Where(r => !r.Name.StartsWith("os.", StringComparison.Ordinal)).OrderBy(r => r.Name, StringComparer.Ordinal)
        .Select(r => $"{r.Name}={r.Value.GetProperty("state").GetString()}{(r.Value.TryGetProperty("code", out var c) ? "/" + c.GetString() : "")}"));

    private static void Agent()
    {
        var full = Json(true, "disabled", "disabled", ChromeId, EdgeId, ["bad.com"], os: """{"standardUser":true}""");
        const string applied = "browser.devTools=applied browser.incognito=applied browser.managed=applied browser.onlyManaged=applied web.blocked=applied";
        using (var rig = new OsChecks.PolicyRig())
        {
            var registry = new FakeBrowserRegistry();
            List<string> running = [];
            var broken = false;
            var manifest = Path.Combine(rig.Os.Dir, "uz.netschool.web.json");
            rig.Browser = new BrowserPolicy(new BrowserJournal(registry, Path.Combine(rig.Os.Dir, "browser-journal.json")), manifest, HostExe, () => { },
                _ => broken ? throw new IOException("snapshot") : running, rig.Clock);
            rig.Restart();
            rig.Hub.Body = full;
            rig.Step();
            Check.Eq(Rules(rig.Hub), applied, "brauzer qoidalari bazaviy receipt'da");
            Check.True(Last(rig.Hub, "baseline").GetProperty("rules").TryGetProperty("os.standardUser", out _), "OS qoidalari ham shu receipt'da");
            Check.True(Values(registry, Blocklist) == "1=.bad.com" && registry.Read(Host, "")!.Equals(manifest) &&
                File.ReadAllText(manifest).Contains($"chrome-extension://{ChromeId}/", StringComparison.Ordinal), "HKLM va host manifesti yozildi");

            running.Add("firefox.exe");
            rig.Step(10_000);
            Check.True(Rules(rig.Hub).Contains("browser.onlyManaged=failed/unmanaged_browser", StringComparison.Ordinal), "boshqa brauzer: unmanaged_browser");
            broken = true;
            rig.Step(10_000);
            Check.True(Rules(rig.Hub).Contains("browser.onlyManaged=failed/detect_failed", StringComparison.Ordinal), "aniqlab bo'lmasa detect_failed");
            (broken, running) = (false, []);

            registry.Delete(Chrome, "IncognitoModeAvailability");
            rig.Step(60_000);
            Check.True(Last(rig.Hub, "baseline").GetProperty("repaired").EnumerateArray().Any(r => r.GetString() == "browser.incognito"), "tuzatilgan drift receipt'da");

            registry.Write(Allowlist, "7", "open.example");
            rig.Step(60_000);
            Check.True(Rules(rig.Hub).Contains("web.blocked=failed/existing_policy", StringComparison.Ordinal), "begona allowlist: applied deyilmaydi");
            registry.Delete(Allowlist, "7");

            registry.Delete(Blocklist, "1");
            registry.Fail = key => key == Blocklist;
            rig.Step(60_000);
            Check.True(Rules(rig.Hub).Contains("web.blocked=failed/apply_failed", StringComparison.Ordinal), "yozib bo'lmasa apply_failed");
            registry.Fail = _ => false;

            rig.Hub.Body = Json(true, "allowed", "allowed", ChromeId, null, hash: new string('b', 64));
            rig.Agent.Hint(new BaselineRevision(9, 0), null);
            rig.Step(60_000);
            Check.Eq(Rules(rig.Hub), "browser.managed=failed/extension_unpublished browser.onlyManaged=applied", "Edge ID yo'q: extension_unpublished");
        }

        // Toza o'rnatish: jurnal .NET o'z keshini yozishidan oldin yaratiladi, manifest yozilmasa ham cheklovlar qo'llanadi.
        using (var rig = new OsChecks.PolicyRig())
        {
            var registry = new FakeBrowserRegistry();
            var journal = Path.Combine(rig.Os.Dir, "browser-journal.json");
            var manifest = Path.Combine(rig.Os.Dir, "host.json");
            var untrusted = true;
            rig.Browser = new BrowserPolicy(new BrowserJournal(registry, journal), manifest, HostExe,
                () => { if (untrusted) throw new UnauthorizedAccessException("ishonchsiz katalog"); }, _ => [], rig.Clock);
            rig.Restart();
            rig.Hub.PolicyError = new IOException("offline");
            rig.Step();
            Check.True(File.Exists(journal) && !File.Exists(rig.Cache), "kesh yozilishidan oldin jurnal bor");
            rig.Hub.PolicyError = null;
            registry.Write(Blocklist, "3", ".bad.com");
            rig.Hub.Body = full;
            rig.Step(60_000);
            Check.True(Values(registry, Blocklist) == "3=.bad.com" && registry.Read(Chrome, "IncognitoModeAvailability") is 1u, "manifest yozilmasa ham cheklovlar qo'llanadi");
            Check.True(registry.Read(Host, "") == null && !File.Exists(manifest), "yozib bo'lmagan manifestga host ro'yxatga olinmaydi");
            Check.True(Rules(rig.Hub).Contains("browser.managed=failed/apply_failed", StringComparison.Ordinal) &&
                Rules(rig.Hub).Contains("web.blocked=applied", StringComparison.Ordinal), "faqat browser.managed apply_failed");
            untrusted = false;
            rig.Step(60_000);
            Check.True(registry.Read(Host, "")!.Equals(manifest) && Rules(rig.Hub) == applied, "katalog tuzalgach host ro'yxatga olinadi");

            // Keyingi ishga tushish: kesh bor, lekin jurnal ham bor -> bir xil begona yozuv o'zlashtirilmaydi.
            rig.Restart();
            rig.Hub.Body = Json(blocked: []);
            rig.Step(60_000);
            Check.Eq(Values(registry, Blocklist), "3=.bad.com", "o'z keshimiz Go qoldig'i deb o'qilmaydi");
        }

        // Go keshi bor-u o'qilmadi: bo'sh jurnal yaratilmaydi, kesh ustiga yozilmaydi; o'qilgach Go yozuvlari o'zlashtiriladi.
        using (var rig = new OsChecks.PolicyRig())
        {
            var registry = new FakeBrowserRegistry();
            var journal = Path.Combine(rig.Os.Dir, "browser-journal.json");
            rig.Browser = new BrowserPolicy(new BrowserJournal(registry, journal), Path.Combine(rig.Os.Dir, "host.json"), HostExe, () => { }, _ => [], rig.Clock);
            rig.Restart();
            registry.Write(Blocklist, "1", ".go.com");
            File.WriteAllText(rig.Cache, "{");
            rig.Hub.Body = Json(blocked: ["new.com"]);
            rig.Step();
            Check.True(!File.Exists(journal) && File.ReadAllText(rig.Cache) == "{" && Values(registry, Blocklist) == "1=.go.com",
                "o'qilmagan kesh: jurnal, kesh va reyestr o'zgarmaydi");
            Check.True(Rules(rig.Hub).Contains("web.blocked=failed/apply_failed", StringComparison.Ordinal), "o'qilmagan kesh: applied deyilmaydi");
            File.WriteAllText(rig.Cache, Json(blocked: ["go.com"]));
            rig.Step(60_000);
            Check.True(File.Exists(journal) && registry.Names(Blocklist) is [var name] && registry.Read(Blocklist, name) is ".new.com",
                "kesh o'qilgach Go yozuvi o'zlashtiriladi va almashtiriladi");
        }

        // Bo'sh kesh (elektr uzilishi; Go uni yo'q deb o'qiydi): jurnal yaratiladi, siyosat qo'llanadi va kesh qayta yoziladi.
        using (var rig = new OsChecks.PolicyRig())
        {
            var registry = new FakeBrowserRegistry();
            var journal = Path.Combine(rig.Os.Dir, "browser-journal.json");
            rig.Browser = new BrowserPolicy(new BrowserJournal(registry, journal), Path.Combine(rig.Os.Dir, "host.json"), HostExe, () => { }, _ => [], rig.Clock);
            rig.Restart();
            File.WriteAllBytes(rig.Cache, []);
            rig.Hub.Body = Json(blocked: ["new.com"]);
            rig.Step();
            Check.True(File.Exists(journal) && Values(registry, Blocklist) == "1=.new.com" && File.ReadAllText(rig.Cache) == rig.Hub.Body &&
                Rules(rig.Hub).Contains("web.blocked=applied", StringComparison.Ordinal), "bo'sh kesh yo'q deb olinadi");
        }

        var lesson = new LessonRevision(LessonId, 1);
        var revision = new BaselineRevision(1, 0);
        using (var rig = new OsChecks.PolicyRig())
        {
            var registry = new FakeBrowserRegistry();
            BrowserPolicy Policy() => new(new BrowserJournal(registry, Path.Combine(rig.Os.Dir, "browser-journal.json")), Path.Combine(rig.Os.Dir, "host.json"), HostExe,
                () => { }, _ => [], rig.Clock);
            rig.Browser = Policy();
            rig.Restart();
            rig.Hub.Body = Json(blocked: ["bad.com"]);
            rig.Step();
            rig.Hub.Body = Json(blocked: ["bad.com"], lesson: Lesson("allowlist", ["good.com"]));
            rig.Agent.Hint(revision, null, lesson);
            rig.Step(1_000);
            Check.True(Values(registry, Blocklist) == "1=.bad.com 2=*" || Values(registry, Blocklist) == "1=* 2=.bad.com", "dars qatlami HKLM'da");
            Check.Eq(Values(registry, Allowlist), "1=.good.com", "dars allowlist'i");
            Check.Eq(Rules(rig.Hub, "lesson"), "web.lesson=applied", "dars receipt'i");
            Check.True(Last(rig.Hub, "lesson") is var sent && sent.GetProperty("lessonId").GetString() == LessonId && sent.GetProperty("version").GetInt32() == 1 &&
                sent.GetProperty("hash").GetString() == HL, "dars receipt kaliti");

            var fetches = rig.Hub.Fetches;
            rig.Clock.Advance(100_000);
            rig.Agent.Hint(revision, null, lesson);
            rig.Step(100_000);
            Check.True(registry.Names(Allowlist).Count == 1 && rig.Hub.Fetches == fetches, "bir xil ishora lease'ni uzaytiradi (qayta olinmaydi)");
            rig.Agent.Hint(revision, null, null);
            rig.Step();
            Check.True(registry.Names(Allowlist).Count == 0 && Values(registry, Blocklist).EndsWith("=.bad.com", StringComparison.Ordinal), "ishorasiz dars darhol olib tashlanadi");

            rig.Agent.Hint(revision, null, lesson);
            rig.Step(1_000);
            Check.Eq(registry.Names(Allowlist).Count, 1, "dars qayta boshlandi");
            rig.Hub.PolicyError = new IOException("offline");
            rig.Step(121_000);
            Check.Eq(registry.Names(Allowlist).Count, 0, "hub jim: lease tugaydi");

            rig.Hub.PolicyError = null;
            rig.Agent.Hint(revision, null, null);
            rig.Agent.Hint(revision, null, lesson);
            rig.Step(31_000);
            Check.Eq(registry.Names(Allowlist).Count, 1, "dars yana keldi");
            // Qayta ishga tushish (reboot): kesh darsni olib yurmaydi.
            rig.Hub.PolicyError = new IOException("offline");
            rig.Browser = Policy();
            rig.Restart();
            rig.Step();
            Check.True(registry.Names(Allowlist).Count == 0 && registry.Names(Blocklist).Count == 1, "restartdan keyin dars tiklanmaydi, bazaviy qoladi");
        }

        var state = JsonSerializer.Deserialize($$$$$"""{"locked":false,"sequence":null,"leaseSeconds":0,"lesson":{"lessonId":"{{{{{LessonId}}}}}","version":2}}""", DeviceJson.Default.HelperLockState)!;
        Check.Eq(state.Lesson, new LessonRevision(LessonId, 2), "lock-state dars ishorasi o'qiladi");
        var heartbeat = JsonSerializer.Deserialize($$$$$"""{"heartbeatIntervalSeconds":10,"lesson":null,"policy":{"baseline":{"org":3,"site":1},"lesson":null}}""", DeviceJson.Default.HeartbeatResponse)!;
        Check.Eq(heartbeat.Policy, new PolicyHint(new BaselineRevision(3, 1), null), "heartbeat siyosat ishorasi o'qiladi");
    }
}
