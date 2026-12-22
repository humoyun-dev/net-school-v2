using System.Globalization;
using System.Text.Json;
using NetSchool.Student.Windows;

// `Strings` (talaba oynasi) Companion `i18n.ts` bilan: kalitlar to'plami, tartibi va matnlari vektordan, til tanlash `pickLocale` kabi.
internal static class I18nChecks
{
    public static void Run()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/companion-vectors.json")));
        var keys = doc.RootElement.GetProperty("i18nKeys");
        var text = doc.RootElement.GetProperty("i18nText");
        var tables = new Dictionary<string, Strings> { ["uz"] = Strings.Uzbek, ["ru"] = Strings.Russian, ["en"] = Strings.English };
        var sets = new List<string[]>();
        foreach (var (locale, strings) in tables)
        {
            var expected = keys.GetProperty(locale).EnumerateArray().Select(k => k.GetString()!).ToArray();
            var actual = strings.Keys.Where(k => !Strings.Extra.Contains(k)).ToArray();
            Check.True(expected.Length > 15 && actual.SequenceEqual(expected), $"{locale}: Companion kalitlari va tartibi vektor bilan bir xil ({expected.Length} ta)");
            sets.Add([.. strings.Keys.Order(StringComparer.Ordinal)]);
            foreach (var key in expected)
                Check.Eq(strings[key], text.GetProperty(locale).GetProperty(key).GetString()!, $"{locale}.{key} matni i18n.ts bilan bir xil");
            foreach (var (key, value) in strings.Keys.Select(k => (k, strings[k])))
                Check.True(value.Trim().Length > 0 && !value.Contains('<') && !value.Contains('>'), $"{locale}.{key} bo'sh emas va HTML emas");
            foreach (var key in Strings.Extra)
                Check.True(strings.Keys.Contains(key), $"{locale}: qo'shimcha kalit {key}");
            Check.True(strings["fileReceived"].Contains("{name}"), $"{locale}: fileReceived {{name}} o'rnini egallovchisi bor");
        }
        Check.True(sets[0].SequenceEqual(sets[1]) && sets[1].SequenceEqual(sets[2]), "uch tilda kalitlar to'plami bir xil");

        // `pickLocale`: ru/en bo'lsa shu, qolgan hamma holatda o'zbekcha.
        foreach (var (name, expected) in new[] { ("ru-RU", "ru"), ("ru", "ru"), ("en-US", "en"), ("en", "en"), ("en-GB", "en"), ("uz-UZ", "uz"),
                     ("uz-Cyrl-UZ", "uz"), ("de-DE", "uz"), ("fr", "uz"), ("zz", "uz"), ("", "uz") })
            Check.True(ReferenceEquals(Strings.For(CultureInfo.GetCultureInfo(name)), tables[expected]), $"til tanlash: '{name}' -> {expected}");
        Check.Eq(Strings.Russian.Format("fileReceived", "a.docx"), "Преподаватель прислал файл: a.docx. Он в папке NetSchool.", "Format {name} o'rnini bosadi");
    }
}
