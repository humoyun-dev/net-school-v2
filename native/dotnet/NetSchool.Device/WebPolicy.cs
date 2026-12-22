using System.Text.Json;
using System.Text.RegularExpressions;
using NetSchool.Device.Helper;

namespace NetSchool.Device;

// Veb siyosatining umumiy qismi: hub javobidagi `web` va `lesson` (`contracts/policy.ts`), kengaytma hisoboti va
// `\\.\pipe\netschool-web-<sessiya>` protokoli (Companion `web-pipe.ts`: har xabar bitta JSON qator).

public sealed record LessonRevision(string LessonId, long Version);

// Heartbeat'dagi siyosat ishorasi (`policyHintSchema`).
public sealed record PolicyHint
{
    public required BaselineRevision Baseline { get; init; }
    public required LessonRevision? Lesson { get; init; }

    public PolicyHint() { }

    [System.Diagnostics.CodeAnalysis.SetsRequiredMembers]
    public PolicyHint(BaselineRevision baseline, LessonRevision? lesson) => (Baseline, Lesson) = (baseline, lesson);
}

// Faol dars qatlami. LeaseSeconds: hub qayta tasdiqlamasa shuncha vaqtdan keyin olib tashlanadi.
public sealed record WebLesson(string LessonId, long Version, string Hash, string Mode, IReadOnlyList<string> Patterns, long LeaseSeconds);

internal static partial class WebRules
{
    // Tashkilot va site ro'yxatlari birlashmasi (har biri <= 500); dars ro'yxati <= 500.
    private const int MaxBlocked = 1000, MaxLessonPatterns = 500, MaxPatternLength = 300;
    private const long MaxLeaseSeconds = 43_200;

    // domain `normalizePattern` chiqishi: `host[/yo'l]` yoki `*.host[/yo'l]`. Qiymat registrga yoziladi: sxema, port,
    // `*`, `%` va bo'shliqlar bo'lmasligi shart.
    [GeneratedRegex(@"\A(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(/[A-Za-z0-9._~/-]*)?\z")]
    private static partial Regex Pattern();

    [GeneratedRegex(@"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z")]
    private static partial Regex Uuid();

    private static List<string> Patterns(JsonElement list, int max)
    {
        var found = new List<string>();
        foreach (var item in list.EnumerateArray())
        {
            var text = item.GetString();
            if (found.Count >= max || text == null || text.Length > MaxPatternLength || !Pattern().IsMatch(text))
                throw new InvalidDataException("siyosat javobida sayt ro'yxati yaroqsiz");
            found.Add(text);
        }
        return found;
    }

    public static List<string> Blocked(JsonElement document) => Patterns(document.GetProperty("web").GetProperty("blocked"), MaxBlocked);

    // Yaroqsiz bo'lsa null.
    public static WebLesson? Lesson(JsonElement lesson)
    {
        try
        {
            var web = lesson.GetProperty("document").GetProperty("web");
            var parsed = new WebLesson(lesson.GetProperty("lessonId").GetString() ?? "", lesson.GetProperty("version").GetInt64(),
                lesson.GetProperty("hash").GetString() ?? "", web.GetProperty("mode").GetString() ?? "", Patterns(web.GetProperty("patterns"), MaxLessonPatterns),
                lesson.GetProperty("leaseSeconds").GetInt64());
            return Uuid().IsMatch(parsed.LessonId) && parsed.Version >= 1 && HelperPolicy.ContentHash().IsMatch(parsed.Hash) &&
                parsed.Mode is "off" or "allowlist" or "blocklist" && parsed.LeaseSeconds is >= 1 and <= MaxLeaseSeconds ? parsed : null;
        }
        catch (Exception e) when (e is InvalidDataException or InvalidOperationException or KeyNotFoundException or FormatException) { return null; }
    }
}

// Kengaytma tasdig'i (`{type:'applied', ...}`).
public sealed partial record ExtensionReport(string Browser, string ExtensionVersion, string? BaselineHash, string? LessonHash)
{
    [GeneratedRegex(@"\A[0-9.]{1,32}\z")]
    private static partial Regex VersionShape();

    // Qat'iy: aynan shu besh maydon. Yaroqsiz bo'lsa null.
    public static ExtensionReport? Parse(ReadOnlyMemory<byte> line)
    {
        try
        {
            using var json = JsonDocument.Parse(line);
            var fields = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var field in json.RootElement.EnumerateObject())
                if (!fields.TryAdd(field.Name, field.Value)) return null;
            if (fields.Count != 5 || fields["type"].GetString() != "applied") return null;
            var (browser, version) = (fields["browser"].GetString(), fields["extensionVersion"].GetString());
            var (baseline, lesson) = (fields["baselineHash"].GetString(), fields["lessonHash"].GetString());
            return browser is "chrome" or "edge" && version != null && VersionShape().IsMatch(version) && Hash(baseline) && Hash(lesson)
                ? new ExtensionReport(browser, version, baseline, lesson)
                : null;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or ArgumentException) { return null; }

        static bool Hash(string? value) => value == null || HelperPolicy.ContentHash().IsMatch(value);
    }
}

public static class WebPipe
{
    public const int MaxLineBytes = 1024 * 1024;

    public static string Name(uint session) => $"netschool-web-{session}";

    // Bitta ulanish: joriy siyosat va har o'zgarishda push, mijozdan hisobot qatorlari. Noto'g'ri yoki juda uzun qator,
    // uzilish, `writeTimeout` ichida o'qilmagan push yoki `ct` ulanishni yakunlaydi (oqimni chaqiruvchi yopadi).
    // `browser` berilgan bo'lsa (jarayon tekshiruvi aniqlagan) boshqa brauzer nomidan hisobot qabul qilinmaydi.
    // Push navbati yo'q: faqat "o'zgardi" belgisi, shuning uchun sekin mijoz xotira yig'maydi.
    public static async Task ServeAsync(Stream stream, PolicySync sync, string? browser, TimeSpan writeTimeout, CancellationToken ct)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var changed = new SemaphoreSlim(1, 1);
        void OnChanged()
        {
            try { changed.Release(); }
            catch (SemaphoreFullException) { }
        }
        sync.Changed += OnChanged;
        try
        {
            var writing = WriteAsync();
            var reading = ReadAsync();
            await Task.WhenAny(writing, reading);
            await stop.CancelAsync();
            await Task.WhenAll(writing, reading);
        }
        finally { sync.Changed -= OnChanged; }

        async Task WriteAsync()
        {
            try
            {
                for (;;)
                {
                    await changed.WaitAsync(stop.Token);
                    using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                    limit.CancelAfter(writeTimeout);
                    await stream.WriteAsync(sync.Push(), limit.Token).AsTask().WaitAsync(limit.Token);
                }
            }
            catch (Exception e) when (e is OperationCanceledException or IOException or ObjectDisposedException) { }
        }

        async Task ReadAsync()
        {
            try
            {
                var buffer = new byte[16 * 1024];
                var line = new MemoryStream();
                for (;;)
                {
                    var read = await stream.ReadAsync(buffer, stop.Token).AsTask().WaitAsync(stop.Token);
                    if (read == 0) return;
                    var rest = buffer.AsMemory(0, read);
                    for (var end = rest.Span.IndexOf((byte)'\n'); end >= 0; end = rest.Span.IndexOf((byte)'\n'))
                    {
                        line.Write(rest.Span[..end]);
                        rest = rest[(end + 1)..];
                        if (line.Length > MaxLineBytes) return;
                        var report = ExtensionReport.Parse(line.ToArray());
                        if (report == null || browser != null && report.Browser != browser) return;
                        sync.OnReport(report);
                        line.SetLength(0);
                    }
                    line.Write(rest.Span);
                    if (line.Length > MaxLineBytes) return;
                }
            }
            catch (Exception e) when (e is OperationCanceledException or IOException or ObjectDisposedException) { }
        }
    }
}
