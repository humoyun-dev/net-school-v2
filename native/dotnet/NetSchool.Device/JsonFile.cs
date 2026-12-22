using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace NetSchool.Device;

// Holat atomar JSON fayllarida saqlanadi (SQLite yo'q). Yozuv: vaqtinchalik fayl, diskka flush, so'ng almashtirish.
public static class JsonFile
{
    // Fayl yo'q yoki buzilgan bo'lsa null: chaqiruvchi toza holatdan boshlaydi.
    public static T? Read<T>(string path, JsonTypeInfo<T> type) where T : class
    {
        try
        {
            // Delete ulashiladi: o'qiyotganimizda yangilanish drayveri `plan.json` ni almashtira olsin.
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            return JsonSerializer.Deserialize(stream, type);
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException or JsonException)
        {
            return null;
        }
    }

    public static void Write<T>(string path, T value, JsonTypeInfo<T> type)
    {
        var full = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        RemoveStaleTemps(full);
        var temp = $"{full}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, value, type);
                stream.Flush(true);
            }
            File.Move(temp, full, overwrite: true);
        }
        catch
        {
            try { File.Delete(temp); } catch (IOException) { }
            throw;
        }
    }

    // Yozuv o'rtasida jarayon o'lsa qolgan vaqtinchalik fayllar: bir soatdan eskisi o'chiriladi (yangisi boshqa yozuvchiniki bo'lishi mumkin).
    private static void RemoveStaleTemps(string full)
    {
        try
        {
            foreach (var stale in Directory.EnumerateFiles(Path.GetDirectoryName(full)!, Path.GetFileName(full) + ".*.tmp"))
                if (File.GetLastWriteTimeUtc(stale) < DateTime.UtcNow.AddHours(-1)) File.Delete(stale);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}
