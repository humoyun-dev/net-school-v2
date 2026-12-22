using System.Text.Json;

namespace NetSchool.Device.Helper;

// Reyestrda turishi kerak bo'lgan bitta qiymat: Data string (REG_SZ) yoki uint (REG_DWORD).
public sealed record BrowserEntry(string Key, string Name, object Data, string Rule);

// Chrome/Edge HKLM siyosati rejasi (Go `browser/plan.go`, sof).
public static class BrowserPlan
{
    public const string ChromePolicies = @"SOFTWARE\Policies\Google\Chrome";
    public const string EdgePolicies = @"SOFTWARE\Policies\Microsoft\Edge";
    public const string ChromeHosts = @"SOFTWARE\Google\Chrome\NativeMessagingHosts";
    public const string EdgeHosts = @"SOFTWARE\Microsoft\Edge\NativeMessagingHosts";
    public const string HostName = "uz.netschool.web";
    public const string ChromeUpdateUrl = "https://clients2.google.com/service/update2/crx";
    public const string EdgeUpdateUrl = "https://edge.microsoft.com/extensionwebstorebase/v1/crx";

    // Raqamli nomli ro'yxat kalitlari. Ularda boshqa mahsulot yozuvlari ham bo'lishi mumkin: faqat o'zimiznikiga tegiladi.
    public static readonly IReadOnlyList<string> ListKeys =
    [
        .. new[] { ChromePolicies, EdgePolicies }.SelectMany(policies => new[]
        {
            policies + @"\ExtensionInstallForcelist", policies + @"\ExtensionInstallBlocklist", policies + @"\URLBlocklist", policies + @"\URLAllowlist",
        }),
    ];

    // DACL qo'yiladigan kalitlar (ota bolasidan oldin).
    public static readonly IReadOnlyList<string> PolicyKeys = [.. ListKeys.Append(ChromePolicies).Append(EdgePolicies).Order(StringComparer.Ordinal)];

    private static readonly (string Key, string Name)[] Singles =
    [
        (ChromePolicies, "BrowserGuestModeEnabled"), (EdgePolicies, "BrowserGuestModeEnabled"),
        (ChromePolicies, "BrowserAddPersonEnabled"), (EdgePolicies, "BrowserAddPersonEnabled"),
        (ChromePolicies, "NativeMessagingUserLevelHosts"), (EdgePolicies, "NativeMessagingUserLevelHosts"),
        (ChromeHosts + @"\" + HostName, ""), (EdgeHosts + @"\" + HostName, ""),
        (ChromePolicies, "IncognitoModeAvailability"), (EdgePolicies, "InPrivateModeAvailability"),
        (ChromePolicies, "DeveloperToolsAvailability"), (EdgePolicies, "DeveloperToolsAvailability"),
    ];

    // Biz yozishimiz mumkin bo'lgan joy (jurnal boshqa kalitni SYSTEM'ga yozdirolmaydi).
    public static bool Owns(string key, string name) =>
        ListKeys.Contains(key) ? name.Length > 0 && name.All(char.IsAsciiDigit) : Singles.Contains((key, name));

    public static List<BrowserEntry> Build(HelperPolicy policy, string manifestPath)
    {
        var plan = new List<BrowserEntry>();
        if (policy.Browser.Managed)
            foreach (var (policies, hosts, id, url) in new[]
            {
                (ChromePolicies, ChromeHosts, policy.ChromeId, ChromeUpdateUrl), (EdgePolicies, EdgeHosts, policy.EdgeId, EdgeUpdateUrl),
            })
            {
                if (id != null) plan.Add(new(policies + @"\ExtensionInstallForcelist", "1", id + ";" + url, "browser.managed"));
                plan.Add(new(policies + @"\ExtensionInstallBlocklist", "1", "*", "browser.managed"));
                plan.Add(new(policies, "BrowserGuestModeEnabled", 0u, "browser.managed"));
                plan.Add(new(policies, "BrowserAddPersonEnabled", 0u, "browser.managed"));
                plan.Add(new(policies, "NativeMessagingUserLevelHosts", 0u, "browser.managed"));
                plan.Add(new(hosts + @"\" + HostName, "", manifestPath, "browser.managed"));
            }
        var (block, allow) = WebLists(policy);
        foreach (var policies in new[] { ChromePolicies, EdgePolicies })
            foreach (var (list, key) in new[] { (block, @"\URLBlocklist"), (allow, @"\URLAllowlist") })
                for (var i = 0; i < list.Count; i++)
                    plan.Add(new(policies + key, (i + 1).ToString(System.Globalization.CultureInfo.InvariantCulture), list[i].Filter, list[i].Rule));
        if (policy.Browser.Incognito == "disabled")
        {
            plan.Add(new(ChromePolicies, "IncognitoModeAvailability", 1u, "browser.incognito"));
            plan.Add(new(EdgePolicies, "InPrivateModeAvailability", 1u, "browser.incognito"));
        }
        if (policy.Browser.DevTools == "disabled")
        {
            plan.Add(new(ChromePolicies, "DeveloperToolsAvailability", 2u, "browser.devTools"));
            plan.Add(new(EdgePolicies, "DeveloperToolsAvailability", 2u, "browser.devTools"));
        }
        return plan;
    }

    // Aniq host (`host`) Chrome'da `.host` (subdomen'siz), `*.host` esa oddiy `host`. Yo'l o'zgarishsiz.
    public static string ChromeFilter(string pattern) => pattern.StartsWith("*.", StringComparison.Ordinal) ? pattern[2..] : "." + pattern;

    // Dars allow'i `allow` bazaviy blok `block` ustidan Chrome'da yutadimi (u holda tashlanadi: bazaviy blok doim ustun).
    // Chromium FilterTakesPrecedence: avval aniq host filtri, keyin uzunroq host, keyin uzunroq yo'l, to'liq tenglikda
    // allowlist. Faqat filtrlar kesishganda ahamiyatli; yo'l oddiy satr prefiksi.
    private static bool AllowBeatsBlock(string block, string allow)
    {
        static (bool Sub, string Host, string Path) Split(string pattern)
        {
            var sub = pattern.StartsWith("*.", StringComparison.Ordinal);
            if (sub) pattern = pattern[2..];
            var slash = pattern.IndexOf('/');
            return slash < 0 ? (sub, pattern, "") : (sub, pattern[..slash], pattern[(slash + 1)..]);
        }
        var (b, a) = (Split(block), Split(allow));
        static bool Under(string x, string y) => x.EndsWith("." + y, StringComparison.Ordinal);
        var overlap = b.Host == a.Host || b.Sub && Under(a.Host, b.Host) || a.Sub && Under(b.Host, a.Host);
        if (!overlap || !(a.Path.StartsWith(b.Path, StringComparison.Ordinal) || b.Path.StartsWith(a.Path, StringComparison.Ordinal))) return false;
        var blockWins = !b.Sub && a.Sub || b.Sub == a.Sub && (b.Host.Length > a.Host.Length || b.Host.Length == a.Host.Length && b.Path.Length > a.Path.Length);
        return !blockWins;
    }

    // Bloklar = bazaviy (+ blocklist darsi); allowlist darsida `*` + bazaviy bloklar va ruxsatlar.
    private static (List<(string Filter, string Rule)> Block, List<(string Filter, string Rule)> Allow) WebLists(HelperPolicy policy)
    {
        List<(string Filter, string Rule)> block = [], allow = [];
        static void Add(List<(string Filter, string Rule)> list, string filter, string rule)
        {
            if (!list.Any(e => e.Filter == filter)) list.Add((filter, rule));
        }
        var lesson = policy.Lesson;
        if (lesson?.Mode == "allowlist") Add(block, "*", "web.lesson");
        foreach (var pattern in policy.Blocked) Add(block, ChromeFilter(pattern), "web.blocked");
        if (lesson?.Mode == "blocklist")
            foreach (var pattern in lesson.Patterns) Add(block, ChromeFilter(pattern), "web.lesson");
        if (lesson?.Mode == "allowlist")
            foreach (var pattern in lesson.Patterns)
                if (!policy.Blocked.Any(b => AllowBeatsBlock(b, pattern))) Add(allow, ChromeFilter(pattern), "web.lesson");
        return (block, allow);
    }

    // Native messaging host manifesti (deterministik). Faqat ID'si bor brauzer kengaytmasi ruxsat oladi.
    public static byte[] HostManifest(string hostExe, string? chromeId, string? edgeId)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteString("name", HostName);
            json.WriteString("description", "NetSchool web policy host");
            json.WriteString("path", hostExe);
            json.WriteString("type", "stdio");
            json.WriteStartArray("allowed_origins");
            foreach (var id in new[] { chromeId, edgeId }.OfType<string>().Order(StringComparer.Ordinal))
                json.WriteStringValue($"chrome-extension://{id}/");
            json.WriteEndArray();
            json.WriteEndObject();
        }
        return buffer.ToArray();
    }

    // Manifestdagi ruxsat etilgan kengaytma origin'lari; o'qilmasa bo'sh.
    public static IReadOnlyList<string> Origins(byte[] manifest)
    {
        try
        {
            using var json = JsonDocument.Parse(manifest);
            return [.. json.RootElement.GetProperty("allowed_origins").EnumerateArray().Select(o => o.GetString()).OfType<string>()];
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException) { return []; }
    }
}

// Jarayonlar bo'yicha qarorlar (Go `browser/detect.go`).
public static class BrowserProcesses
{
    private static readonly string[] Other = ["firefox.exe", "browser.exe", "opera.exe", "brave.exe", "vivaldi.exe", "chromium.exe", "iexplore.exe"];

    private static string Base(string path) => path[(path.LastIndexOf('\\') + 1)..];

    private static bool Trusted(string image, IReadOnlyList<string> programFiles) => programFiles.Any(directory =>
        directory.Length > 0 && image.StartsWith(ProcDecision.Normalize(directory).TrimEnd('\\') + @"\", StringComparison.Ordinal));

    // Siyosat qo'llanmaydigan brauzer nomlari (takrorsiz, saralangan). Program Files tashqarisidagi chrome.exe/msedge.exe
    // ham boshqarilmaydi (portable nusxa siyosatni o'qimaydi). Nom bo'yicha: qayta nomlangani ko'rinmaydi (P2h allowlist).
    public static IReadOnlyList<string> Unmanaged(IEnumerable<string> images, IReadOnlyList<string> programFiles)
    {
        var found = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var image in images.Select(ProcDecision.Normalize))
        {
            var name = Base(image);
            if (Other.Contains(name) || name is "chrome.exe" or "msedge.exe" && !Trusted(image, programFiles)) found.Add(name);
        }
        return [.. found];
    }

    // Web quvuri mijozi ishonchlimi: bizning xizmat exe'si (native host rejimi), uni Program Files'dagi Chrome yoki Edge
    // ochgan (to'g'ridan-to'g'ri yoki System32\cmd.exe, 32-bit brauzerda SysWOW64\cmd.exe orqali). Natija brauzer nomi yoki null. Har bo'g'in shu sessiyada
    // va ota boladan oldin yaratilgan (PID qayta berilgan bo'lmasin). O'quvchi o'z jarayonining otasini soxtalashtirsa
    // yoki brauzeriga kod kiritsa bu tekshiruv to'xtatmaydi: HKLM siyosati va helper receipt'i bunga bog'liq emas.
    public static string? Host(IReadOnlyDictionary<uint, ProcInfo> processes, uint pid, uint session, string self, string system32, IReadOnlyList<string> programFiles)
    {
        if (!processes.TryGetValue(pid, out var child) || child.Session != session || child.Image != ProcDecision.Normalize(self)) return null;
        var cmd = ProcDecision.Normalize(system32.TrimEnd('\\') + @"\cmd.exe");
        var wow = ProcDecision.Normalize(system32[..(system32.TrimEnd('\\').LastIndexOf('\\') + 1)] + @"SysWOW64\cmd.exe");
        for (var hop = 0; hop < 2; hop++)
        {
            if (child.Stale || child.Created == 0 || !processes.TryGetValue(child.ParentPid, out var parent) || parent.Session != session ||
                parent.Created == 0 || parent.Created > child.Created)
                return null;
            if (hop == 0 && (parent.Image == cmd || parent.Image == wow))
            {
                child = parent;
                continue;
            }
            if (!Trusted(parent.Image, programFiles)) return null;
            return Base(parent.Image) switch { "chrome.exe" => "chrome", "msedge.exe" => "edge", _ => null };
        }
        return null;
    }
}
