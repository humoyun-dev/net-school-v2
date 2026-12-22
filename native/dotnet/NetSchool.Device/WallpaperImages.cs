using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Maktab oboi rasmining izi (`wallpaperImageSchema`); baytlar `GET /api/v1/device/wallpaper/<sha256>` dan.
public sealed partial record WallpaperImage(string Sha256, string ContentType, long Size)
{
    private const long MaxBytes = 10 * 1024 * 1024;

    [GeneratedRegex(@"\A[0-9a-f]{64}\z")]
    private static partial Regex Hash();

    [JsonIgnore]
    public string FileName => Sha256 + (ContentType == "image/png" ? ".png" : ".jpg");

    [JsonIgnore]
    public bool Valid => Hash().IsMatch(Sha256) && ContentType is "image/jpeg" or "image/png" && Size is >= 1 and <= MaxBytes;

    // Yaroqsiz yoki yo'q rasm — null (fayl nomi shu qiymatlardan yasaladi).
    public static WallpaperImage? Parse(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object) return null;
        string Text(string name) => value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        var size = value.TryGetProperty("size", out var s) && s.ValueKind == JsonValueKind.Number && s.TryGetInt64(out var n) ? n : 0;
        var image = new WallpaperImage(Text("sha256"), Text("contentType"), size);
        return image.Valid ? image : null;
    }

    // Fayl shu rasmning o'zimi (yo'q yoki o'qilmasa — yo'q).
    public static bool Matches(string path, string sha256)
    {
        try
        {
            using var stream = File.OpenRead(path);
            return Convert.ToHexStringLower(SHA256.HashData(stream)) == sha256;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }
}

// Companion `wallpaper-image.ts`: rasm imzo bilan `.part` ga yuklanadi, SHA-256 tekshiriladi va faqat shundan keyin
// `<sha256>.<jpg|png>` bo'ladi. `Ensure` tarmoqni kutmaydi; bitta oqimdan chaqiriladi.
public sealed partial class WallpaperImages(Func<string, string, long, CancellationToken, Task> download, string directory, IClock clock, Action<string>? log = null)
{
    private const long RetryMs = 60_000;

    [GeneratedRegex(@"\A[0-9a-f]{64}\.(jpg|png)\z|\.part\z")]
    private static partial Regex Kept();

    private volatile string? _ready;
    private Task _task = Task.CompletedTask;
    private string _wanted = "";
    private long _attemptAt;

    // Sinov va to'xtash uchun.
    public Task Completion => _task;

    public void Ensure(WallpaperImage? image)
    {
        if (image == null || _ready == image.Sha256 || !_task.IsCompleted) return;
        // Yiqilgan yuklash 60 s dan keyin qayta; boshqa rasm darhol.
        var now = clock.MonotonicMs;
        if (_wanted == image.Sha256 && now - _attemptAt < RetryMs) return;
        (_wanted, _attemptAt) = (image.Sha256, now);
        _task = Task.Run(() => FetchAsync(image));
    }

    private async Task FetchAsync(WallpaperImage image)
    {
        var final = Path.Combine(directory, image.FileName);
        var temp = Path.Combine(directory, $"{Guid.NewGuid():D}.part");
        try
        {
            // Katalogni `download` tayyorlaydi (xizmatda himoyalangan DACL bilan).
            // Oldingi ishga tushishdan qolgan fayl ham qayta tekshiriladi (diskda o'zgargan bo'lishi mumkin).
            if (!WallpaperImage.Matches(final, image.Sha256))
            {
                await download($"/api/v1/device/wallpaper/{image.Sha256}", temp, image.Size, CancellationToken.None);
                if (!WallpaperImage.Matches(temp, image.Sha256)) throw new InvalidDataException("yuklangan oboi rasmi SHA-256 ga mos emas");
                File.Move(temp, final, overwrite: true);
            }
            _ready = image.Sha256;
            // Faqat joriy rasm qoladi.
            foreach (var path in Directory.GetFiles(directory))
                if (Kept().IsMatch(Path.GetFileName(path)) && Path.GetFileName(path) != image.FileName) TryDelete(path);
        }
        catch (Exception e) { log?.Invoke($"oboi rasmi: {e.Message}"); }
        finally { TryDelete(temp); }
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}
