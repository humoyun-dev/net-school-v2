using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Dars fayllari (Companion `files.ts`). Hub yoki quvurdan kelgan nom hech qachon yo'lga aylanmaydi.
public static partial class LessonFileNames
{
    private const int MaxLength = 150;
    private const int MaxExtension = 20;

    // Windows zaxira nomlari (kengaytmasi va oldidagi bo'sh joy bilan ham).
    [GeneratedRegex(@"^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³])\s*(\..*)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Reserved();

    // Companion `safeName` bilan bir xil natija (`companion-vectors.json`); qo'shimcha: yo'nalish belgilari, yolg'iz surrogat va yana bir necha
    // zaxira nom almashtiriladi.
    public static string SafeName(string name)
    {
        var clean = new StringBuilder(name.Length);
        for (var i = 0; i < name.Length; i++)
        {
            var c = name[i];
            if (char.IsHighSurrogate(c) && i + 1 < name.Length && char.IsLowSurrogate(name[i + 1])) clean.Append(c).Append(name[++i]);
            else clean.Append(c is '\\' or '/' or ':' or '*' or '?' or '"' or '<' or '>' or '|' || c is < ' ' or '\u007f' || char.IsSurrogate(c) ||
                              char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format ? '_' : c);
        }
        var result = clean.ToString().Trim().TrimEnd('.', ' ');
        if (result.Length == 0) return "fayl";
        if (Reserved().IsMatch(result)) result = "_" + result;
        if (result.Length <= MaxLength) return result;
        var extension = Extension(result);
        if (extension.Length > MaxExtension) extension = extension[..MaxExtension];
        var keep = MaxLength - extension.Length;
        if (char.IsHighSurrogate(result[keep - 1])) keep--;
        return (result[..keep] + extension).TrimEnd('.', ' ');
    }

    // Node `extname`: nom boshidagi nuqta kengaytma emas (`Path.GetExtension(".x")` boshqacha).
    private static string Extension(string name)
    {
        var dot = name.LastIndexOf('.');
        return dot <= 0 ? "" : name[dot..];
    }

    public static string Numbered(string safeName, int n)
    {
        if (n == 1) return safeName;
        var extension = Extension(safeName);
        return $"{safeName[..^extension.Length]} ({n}){extension}";
    }
}

// Bitta faylni papkaga saqlash, o'quvchi huquqi bilan bajariladi (UI: `Documents\NetSchool`; DeviceHost: `--files-dir`).
// Mavjud fayl ustidan hech qachon yozilmaydi (" (n)"). Nomi, hajmi va SHA-256 si bir xil fayl bor bo'lsa `Existing`: qayta yetkazishda nusxa yo'q.
public sealed class FolderSave : IDisposable
{
    private const int MaxCopies = 999;
    private const int MoveAttempts = 5;
    private const string TempPrefix = ".ns-";

    private readonly string _folder, _name, _sha256;
    private readonly long _size;
    private readonly IncrementalHash _hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    private FileStream? _file;
    private string? _temp;
    private long _written;

    private FolderSave(string folder, string name, long size, string sha256) => (_folder, _name, _size, _sha256) = (folder, name, size, sha256);

    public string? Existing { get; private set; }

    public bool Complete => _written == _size;

    public static FolderSave Open(string folder, string name, long size, string sha256)
    {
        Directory.CreateDirectory(folder);
        Sweep(folder);
        var save = new FolderSave(folder, LessonFileNames.SafeName(name), size, sha256);
        for (var n = 1; n <= MaxCopies; n++)
        {
            var candidate = LessonFileNames.Numbered(save._name, n);
            var path = Path.Combine(folder, candidate);
            if (!File.Exists(path) && !Directory.Exists(path)) break;
            if (!save.Same(path)) continue;
            save.Existing = candidate;
            return save;
        }
        save._temp = Path.Combine(folder, $"{TempPrefix}{Guid.NewGuid():N}.part");
        save._file = new FileStream(save._temp, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        return save;
    }

    public void Write(ReadOnlySpan<byte> chunk)
    {
        if (_file == null || _written + chunk.Length > _size) throw new InvalidDataException("fayl e'lon qilinganidan katta");
        _file.Write(chunk);
        _hash.AppendData(chunk);
        _written += chunk.Length;
    }

    // Saqlangan fayl nomi. Hajm yoki SHA-256 mos kelmasa InvalidDataException (vaqtinchalik fayl `Dispose` da o'chadi).
    public string Commit()
    {
        if (Existing != null) return Existing;
        if (_file == null || !Complete) throw new InvalidDataException("fayl to'liq kelmadi");
        _file.Flush(true);
        _file.Dispose();
        _file = null;
        if (Convert.ToHexStringLower(_hash.GetHashAndReset()) != _sha256) throw new InvalidDataException("fayl nazorat yig'indisiga mos emas");
        var attempt = 0;
        for (var n = 1; n <= MaxCopies;)
        {
            var candidate = LessonFileNames.Numbered(_name, n);
            var path = Path.Combine(_folder, candidate);
            try
            {
                File.Move(_temp!, path, overwrite: false);
                _temp = null;
                return candidate;
            }
            catch (IOException) when (File.Exists(path) || Directory.Exists(path))
            {
                if (Same(path)) return candidate;
                n++;
            }
            // Antivirus yoki indekslovchi yangi faylni qisqa vaqt ushlab turadi.
            catch (Exception e) when (e is IOException or UnauthorizedAccessException && ++attempt < MoveAttempts)
            {
                Thread.Sleep(200);
            }
        }
        throw new IOException("bir xil nomli fayl juda ko'p");
    }

    private bool Same(string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length != _size) return false;
            using var stream = info.OpenRead();
            return Convert.ToHexStringLower(SHA256.HashData(stream)) == _sha256;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }

    // Saqlash o'rtasida jarayon o'lsa qolgan vaqtinchalik fayllar.
    private static void Sweep(string folder)
    {
        try
        {
            foreach (var stale in Directory.EnumerateFiles(folder, TempPrefix + "*.part"))
                if (File.GetLastWriteTimeUtc(stale) < DateTime.UtcNow.AddDays(-1)) File.Delete(stale);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public void Dispose()
    {
        _file?.Dispose();
        _file = null;
        _hash.Dispose();
        if (_temp == null) return;
        try { File.Delete(_temp); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        _temp = null;
    }
}

// Xizmat tekshirgan faylni o'quvchi huquqi bilan saqlaydigan tomon (quvur orqali UI yoki sinov xosti).
public interface IFileSaver
{
    // false: saqlaydigan hech kim yo'q (UI ulanmagan); yuklab olish keyingi yetkazishga qoladi.
    bool Ready { get; }
    // Saqlangan fayl nomi. Disk to'lsa `LessonFiles.DiskFull()`, UI uzilsa `TransientDeliveryException`.
    Task<string> SaveAsync(string name, long size, string sha256, Stream content, CancellationToken ct);
}

// `file.deliver` (D06): xizmat `dir\<commandId>.part` ga yuklaydi, hajm va SHA-256 ni tekshiradi, so'ng saqlash uchun beradi.
// Payload va fayl baytlari hubdan: hammasi ishonchsiz deb tekshiriladi.
public sealed class LessonFiles : IFileDelivery
{
    // Hubning `FILES_MAX_BYTES` yuqori chegarasi.
    private const long MaxBytes = int.MaxValue;
    // Yuklashdan keyin tizim diskida shuncha joy qolishi kerak.
    private const long FreeReserve = 256L << 20;

    private readonly HubClient _hub;
    private readonly string _dir;
    private readonly IFileSaver _saver;
    private readonly Func<string, long> _freeBytes;

    public LessonFiles(HubClient hub, string dir, IFileSaver saver, Func<string, long>? freeBytes = null)
    {
        (_hub, _dir, _saver, _freeBytes) = (hub, Path.GetFullPath(dir), saver, freeBytes ?? FreeBytes);
        // Oldingi ishga tushishdan qolgan yarim yuklashlar.
        try
        {
            if (Directory.Exists(_dir))
                foreach (var part in Directory.EnumerateFiles(_dir, "*.part")) File.Delete(part);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public static IOException DiskFull() => new("diskda joy yetarli emas", unchecked((int)0x8007_0070));

    // Windows ERROR_DISK_FULL (112) / ERROR_HANDLE_DISK_FULL (39) va Unix ENOSPC (28): "diskda joy yo'q" bildirishnomasi.
    public static bool IsDiskFull(Exception e) => e is IOException io && ((io.HResult & 0xFFFF) is 112 or 39 || io.HResult == 28);

    public async Task<string> ReceiveAsync(Guid commandId, JsonElement payload, CancellationToken ct)
    {
        var offer = Parse(payload);
        if (!_saver.Ready) throw new TransientDeliveryException("o'quvchi oynasi ulanmagan");
        Directory.CreateDirectory(_dir);
        var part = Path.Combine(_dir, $"{commandId}.part");
        // Band fayl (antivirus) keyingi yetkazishda bo'shaydi: natija yozilmaydi.
        try { File.Delete(part); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw new TransientDeliveryException("vaqtinchalik fayl band", e); }
        if (_freeBytes(_dir) < offer.Size + FreeReserve) throw DiskFull();
        try
        {
            await _hub.DownloadAsync($"/api/v1/device/files/{offer.FileId}", part, offer.Size, ct);
            await using var content = File.OpenRead(part);
            if (content.Length != offer.Size || Convert.ToHexStringLower(await SHA256.HashDataAsync(content, ct)) != offer.Sha256)
                throw new InvalidDataException("yuklangan fayl nazorat yig'indisiga mos emas");
            content.Position = 0;
            return await _saver.SaveAsync(offer.Name, offer.Size, offer.Sha256, content, ct);
        }
        finally
        {
            // Tozalash xatosi saqlangan faylni "yiqildi" qilmaydi.
            try { File.Delete(part); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    private static long FreeBytes(string dir)
    {
        try { return new DriveInfo(Path.GetPathRoot(dir)!).AvailableFreeSpace; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return long.MaxValue; }
    }

    private sealed record Offer(Guid FileId, string Name, long Size, string Sha256);

    // `fileDeliverPayloadSchema` (zod strictObject) bilan bir xil qoidalar.
    private static Offer Parse(JsonElement payload)
    {
        if (payload.ValueKind == JsonValueKind.Object && payload.EnumerateObject().Count() == 4 &&
            Text(payload, "fileId") is { } id && DeviceProfile.IsUuid(id) &&
            Text(payload, "name") is { Length: >= 1 and <= 200 } name && !name.EnumerateRunes().Any(Hidden) &&
            payload.TryGetProperty("size", out var number) && number.ValueKind == JsonValueKind.Number && number.TryGetInt64(out var size) && size is > 0 and <= MaxBytes &&
            Text(payload, "sha256") is { Length: 64 } sha && sha.All(char.IsAsciiHexDigitLower))
            return new Offer(Guid.Parse(id), name, size, sha);
        throw new InvalidDataException("file.deliver payload yaroqsiz");
    }

    // Unicode Cc va Cf: hub nomida taqiqlangan.
    internal static bool Hidden(Rune rune) => Rune.GetUnicodeCategory(rune) is System.Globalization.UnicodeCategory.Control or System.Globalization.UnicodeCategory.Format;

    private static string? Text(JsonElement obj, string name) => obj.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
}
