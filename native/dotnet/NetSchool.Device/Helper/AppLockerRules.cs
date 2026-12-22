using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Xml;

namespace NetSchool.Device.Helper;

// Dastur taqiqidan istisno: imzo (publisher) va mahsulot. Name faqat panel uchun.
public sealed record AllowedApp(string Name, string Publisher, string Product);

// O'rnatilgan paketli ilova (`Get-AppxPackage -AllUsers`); `appx-snapshot.json` kalitlari shu nomlar bilan.
public sealed record AppxPackage(string Publisher, string Name);

// AppLocker RuleCollection XML'i (Go `applocker/rules.go` bilan baytma-bayt). Asosiy qoidalar `scripts/poc/applocker/rules.xml`
// dan (assembly'ga qo'shilgan); GUID'lari qat'iy: "bizniki" shular bilan taniladi.
public static class AppLockerRules
{
    public const string ParentId = "./Vendor/MSFT/AppLocker/ApplicationLaunchRestrictions/NetSchool";
    private const string Close = "</RuleCollection>";
    private const string StoreApps = "StoreApps";
    public const int MaxAllowedApps = 50;

    // rules.xml'dagi Type, CSP'dagi InstanceID va CIM klassi. DLL ataylab yo'q. Paketli ilovalar rules.xml'da `Appx`, CSP'da `StoreApps`.
    public static readonly IReadOnlyList<(string Type, string InstanceId, string Class)> Collections =
    [
        ("Exe", "EXE", "MDM_AppLocker_ApplicationLaunchRestrictions01_EXE03"),
        ("Msi", "MSI", "MDM_AppLocker_MSI03"),
        ("Script", "Script", "MDM_AppLocker_Script03"),
        ("Appx", StoreApps, "MDM_AppLocker_ApplicationLaunchRestrictions01_StoreApps03"),
    ];

    private static readonly string Source = LoadSource();

    private static string LoadSource()
    {
        using var stream = typeof(AppLockerRules).Assembly.GetManifestResourceStream("NetSchool.Device.applocker.xml")!;
        using var reader = new StreamReader(stream, new UTF8Encoding(false));
        return reader.ReadToEnd();
    }

    public static string? ClassOf(string instanceId) => Collections.FirstOrDefault(c => c.InstanceId == instanceId).Class;

    // InstanceID → RuleCollection XML (HTML-encode'dan oldin). `StoreApps` ga har paket uchun Everyone publisher+name qoidasi,
    // `Exe` va `Msi` ga har istisno uchun Everyone publisher+product qoidasi qo'shiladi.
    public static IReadOnlyDictionary<string, string> Build(IReadOnlyList<AppxPackage> appx, IReadOnlyList<AllowedApp> allowed)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (type, instanceId, _) in Collections)
        {
            var body = Source[Source.IndexOf($"<RuleCollection Type=\"{type}\"", StringComparison.Ordinal)..];
            body = body[..body.IndexOf(Close, StringComparison.Ordinal)];
            if (instanceId == StoreApps) body += PackageRules(appx);
            if (type is "Exe" or "Msi") body += AllowedRules(type, allowed);
            result[instanceId] = body + Close;
        }
        return result;
    }

    // Publisher yoki Name bo'sh paketlarni tashlaydi, saralaydi va takrorlarni olib tashlaydi.
    public static List<AppxPackage> Usable(IEnumerable<AppxPackage> appx)
    {
        var list = appx.Where(p => !string.IsNullOrEmpty(p.Publisher) && !string.IsNullOrEmpty(p.Name)).ToList();
        list.Sort((a, b) => Order(a.Publisher, b.Publisher) is var byPublisher and not 0 ? byPublisher : Order(a.Name, b.Name));
        return list.Distinct().ToList();
    }

    // Contracts `allowedAppSchema` qoidalari: nom 1-80, publisher 3-400 va "O=" bilan, product 1-200, boshqaruv belgisi yo'q,
    // publisher va product'da "*" yo'q ("ZOOM*" ham butun nashriyotga ruxsat bo'lardi). Uzunlik runa bilan.
    public static bool Valid(AllowedApp a)
    {
        static bool Plain(string? text, int min, int max) =>
            text != null && text == text.Trim() && !text.Any(char.IsControl) && text.EnumerateRunes().Count() is var n && n >= min && n <= max;
        return Plain(a.Name, 1, 80) && Plain(a.Publisher, 3, 400) && a.Publisher.StartsWith("O=", StringComparison.Ordinal) &&
            !a.Publisher.Contains('*') && Plain(a.Product, 1, 200) && !a.Product.Contains('*');
    }

    // Yaroqsiz yozuvlar (va 50 dan ortig'i) tashlanadi: bitta yomon yozuv butun siyosatni olib tashlamasin.
    public static List<AllowedApp> Filter(IEnumerable<AllowedApp> apps)
    {
        var result = new List<AllowedApp>();
        foreach (var app in apps)
            if (result.Count < MaxAllowedApps && Valid(app)) result.Add(app);
        return result;
    }

    // `Policy` xususiyati qiymati (Go `html.EscapeString`).
    public static string Encode(string policy) => new StringBuilder(policy)
        .Replace("&", "&amp;").Replace("'", "&#39;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\"", "&#34;").ToString();

    // Kutilgan to'rt kolleksiyaning hash'i (jurnalning `want` maydoni; Go `hashOf`).
    public static string HashOf(IReadOnlyDictionary<string, string> want)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var (_, instanceId, _) in Collections) hash.AppendData(Encoding.UTF8.GetBytes(want[instanceId] + "\0"));
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    // Bridge qaytargan va biz yozgan Policy bir xil XML'mi: encode qilingan yoki qilinmagan, bo'shliqlar, atributlar tartibi va
    // entity yozilishidan qat'i nazar. Bridge'ning qaytarish shakli sinalmagan.
    public static bool Same(string got, string want)
    {
        try { return Canonical(got) == Canonical(want); }
        catch (XmlException) { return false; }
    }

    private static string Canonical(string policy)
    {
        if (policy.TrimStart().StartsWith("&lt;", StringComparison.Ordinal)) policy = WebUtility.HtmlDecode(policy);
        var settings = new XmlReaderSettings { ConformanceLevel = ConformanceLevel.Fragment, IgnoreComments = true, DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };
        using var reader = XmlReader.Create(new StringReader(policy), settings);
        var result = new StringBuilder();
        static string Quote(string value) => value.Length + ":" + value;
        while (reader.Read())
        {
            switch (reader.NodeType)
            {
                case XmlNodeType.Element:
                    var name = reader.LocalName;
                    var empty = reader.IsEmptyElement;
                    var attributes = new List<string>();
                    while (reader.MoveToNextAttribute()) attributes.Add(reader.LocalName + "=" + Quote(reader.Value));
                    attributes.Sort(StringComparer.Ordinal);
                    result.Append('<').Append(name).Append(' ').AppendJoin(' ', attributes).Append('>');
                    if (empty) result.Append("</").Append(name).Append('>');
                    break;
                case XmlNodeType.EndElement:
                    result.Append("</").Append(reader.LocalName).Append('>');
                    break;
                case XmlNodeType.Text or XmlNodeType.CDATA:
                    if (reader.Value.Trim() is { Length: > 0 } text) result.Append(Quote(text));
                    break;
            }
        }
        return result.ToString();
    }

    private static string PackageRules(IReadOnlyList<AppxPackage> appx)
    {
        var rules = new StringBuilder();
        foreach (var p in Usable(appx))
            rules.Append(Rule(p.Publisher + "\0" + p.Name, "NetSchool: " + Attribute(p.Name), p.Publisher, p.Name));
        return rules.ToString();
    }

    // Faqat imzo (publisher) va mahsulot, BinaryName="*": yo'l qoidasi emas. AppLocker nomlarni registrsiz solishtiradi, Id va
    // tartib ham shunday. Kolleksiya Id'ga kiradi: Exe va Msi Id'lari farq qiladi.
    private static string AllowedRules(string collection, IReadOnlyList<AllowedApp> allowed)
    {
        var seen = new HashSet<(string, string)>();
        var list = allowed.Where(a => Valid(a) && seen.Add((Upper(a.Publisher), Upper(a.Product)))).ToList();
        list.Sort((a, b) => Order(Upper(a.Publisher), Upper(b.Publisher)) is var byPublisher and not 0 ? byPublisher : Order(Upper(a.Product), Upper(b.Product)));
        var rules = new StringBuilder();
        foreach (var a in list)
            rules.Append(Rule("allow\0" + collection + "\0" + Upper(a.Publisher) + "\0" + Upper(a.Product), "NetSchool allow: " + Attribute(a.Name), a.Publisher, a.Product));
        return rules.ToString();
    }

    private static string Rule(string seed, string name, string publisher, string product)
    {
        var id = SHA1.HashData(Encoding.UTF8.GetBytes(seed));
        id[6] = (byte)((id[6] & 0x0f) | 0x50); // UUID v5 ko'rinishi
        id[8] = (byte)((id[8] & 0x3f) | 0x80);
        var hex = Convert.ToHexStringLower(id.AsSpan(0, 16));
        return $"<FilePublisherRule Id=\"{hex[..8]}-{hex[8..12]}-{hex[12..16]}-{hex[16..20]}-{hex[20..]}\" Name=\"{name}\" Description=\"\" " +
            "UserOrGroupSid=\"S-1-1-0\" Action=\"Allow\"><Conditions><FilePublisherCondition PublisherName=\"" + Attribute(publisher) + "\" " +
            "ProductName=\"" + Attribute(product) + "\" BinaryName=\"*\"><BinaryVersionRange LowSection=\"*\" HighSection=\"*\" />" +
            "</FilePublisherCondition></Conditions></FilePublisherRule>";
    }

    // Go `xml.EscapeText`: .NET escaper'lari `&#34;`/`&#39;` bermaydi. XML'da bo'lmaydigan belgi U+FFFD bo'ladi.
    private static string Attribute(string text)
    {
        var result = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes())
            switch (rune.Value)
            {
                case '"': result.Append("&#34;"); break;
                case '\'': result.Append("&#39;"); break;
                case '&': result.Append("&amp;"); break;
                case '<': result.Append("&lt;"); break;
                case '>': result.Append("&gt;"); break;
                case '\t': result.Append("&#x9;"); break;
                case '\n': result.Append("&#xA;"); break;
                case '\r': result.Append("&#xD;"); break;
                case < 0x20 or 0xFFFE or 0xFFFF: result.Append('\uFFFD'); break;
                default: result.Append(rune.ToString()); break;
            }
        return result.ToString();
    }

    // Go `strings.ToUpper` (har runaning oddiy katta harfi). Butun Unicode bo'yicha yagona farq: .NET invariant 'ı' ni o'zgartirmaydi.
    private static string Upper(string text)
    {
        var result = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes()) result.Append(rune.Value == 0x131 ? "I" : Rune.ToUpperInvariant(rune).ToString());
        return result.ToString();
    }

    // Go `strings.Compare`: UTF-8 baytlari tartibi (UTF-16 ordinal surrogate juftlarida farq qiladi).
    private static int Order(string a, string b) => Encoding.UTF8.GetBytes(a).AsSpan().SequenceCompareTo(Encoding.UTF8.GetBytes(b));
}
