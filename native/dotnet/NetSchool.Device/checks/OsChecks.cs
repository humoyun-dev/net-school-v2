using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Task 14 (D08): OS cheklovlarining portable qismi. Kutilgan qiymatlar Go helper kodidan (helper-vectors.json va fixtures/helper:
// sh scripts/migration/helper-vectors.sh) va Companion sinovlaridan.
internal static partial class OsChecks
{
    public static async Task RunAsync()
    {
        using var vectors = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/helper-vectors.json")));
        Rules(vectors.RootElement);
        Block();
        GoJournal(vectors.RootElement);
        await AsyncBlock();
        Engine();
        Wallpapers();
        PolicyParsing(vectors.RootElement);
        PolicyAgent();
        Guard();
        Unreadable();
        await Images();
    }

    private static string Sample(string name) => Check.RepoFile("native/dotnet/NetSchool.Device/checks/fixtures/helper/" + name);

    private static readonly JsonSerializerOptions Web = JsonSerializerOptions.Web;

    private static void Rules(JsonElement vectors)
    {
        var number = 0;
        foreach (var item in vectors.GetProperty("applocker").EnumerateArray())
        {
            number++;
            var appx = item.GetProperty("appx").EnumerateArray()
                .Select(p => new AppxPackage(p.GetProperty("Publisher").GetString()!, p.GetProperty("Name").GetString()!)).ToList();
            var allowed = item.GetProperty("allowed").Deserialize<List<AllowedApp>>(Web)!;
            var got = AppLockerRules.Build(appx, allowed);
            foreach (var expected in item.GetProperty("collections").EnumerateObject())
            {
                var (mine, go) = (got[expected.Name], expected.Value.GetString()!);
                var at = mine.Zip(go).TakeWhile(p => p.First == p.Second).Count();
                string Around(string text) => text[Math.Max(0, at - 60)..Math.Min(text.Length, at + 80)];
                Check.True(mine == go, $"AppLocker XML Go bilan baytma-bayt: {number}-holat {expected.Name}" +
                    (mine == go ? "" : $" (farq {at}: bizda …{Around(mine)}… Go'da …{Around(go)}…)"));
            }
            Check.Eq(got.Count, 4, $"to'rt kolleksiya: {number}-holat");
        }
        // Source'ning o'zi PoC fayli (assembly'ga qo'shilgan nusxa).
        var source = File.ReadAllText(Check.RepoFile("scripts/poc/applocker/rules.xml"));
        var exe = AppLockerRules.Build([], [])["EXE"];
        Check.True(source.Contains(exe[..^"</RuleCollection>".Length], StringComparison.Ordinal) && exe.StartsWith("<RuleCollection Type=\"Exe\"", StringComparison.Ordinal),
            "EXE kolleksiyasi PoC rules.xml dan");

        var one = AppLockerRules.Build([new("CN=X", "a")], [])["StoreApps"];
        Check.True(AppLockerRules.Same(AppLockerRules.Encode(one), one), "encode qilingan yozuv o'ziga teng");
        Check.True(AppLockerRules.Same(one.Replace("Action=\"Allow\"", "Action=\"Allow\" ").Replace("><", ">\n  <"), one), "bo'shliq farqi drift emas");
        Check.True(!AppLockerRules.Same(one.Replace("S-1-1-0", "S-1-5-32-544"), one), "SID o'zgarishi drift");
        Check.True(!AppLockerRules.Same("<buzuq", one), "buzuq XML teng emas");

        foreach (var item in vectors.GetProperty("policy").EnumerateArray())
        {
            using var raw = JsonDocument.Parse(item.GetProperty("raw").GetString()!);
            var os = raw.RootElement.GetProperty("baseline").GetProperty("document").GetProperty("os");
            var input = os.TryGetProperty("allowedApps", out var apps) ? apps.Deserialize<List<AllowedApp>>(Web)! : [];
            var expected = item.GetProperty("os").GetProperty("allowedApps");
            var want = expected.ValueKind == JsonValueKind.Null ? [] : expected.Deserialize<List<AllowedApp>>(Web)!;
            var got = AppLockerRules.Filter(input);
            Check.True(got.SequenceEqual(want), $"yaroqsiz va 50 dan ortiq istisnolar tashlanadi (Go: {want.Count})");
            Check.Eq(input.Count - got.Count, item.GetProperty("dropped").GetInt32(), "tashlanganlar soni");
        }
    }
}
