using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Device.Helper;

// Reyestr (faqat REG_DWORD). root `HKLM` yoki `HKU\<SID>`. Read kalit yoki qiymat yo'q bo'lsa null; Write kalitni yaratadi;
// Delete yo'q qiymatda xato emas.
public interface IRegistry
{
    uint? Read(string root, string key, string name);
    void Write(string root, string key, string name, uint value);
    void Delete(string root, string key, string name);
}

public interface IPolicy
{
    void Apply(string userSid);
    void Restore();
    // Tiklanishi kerak bo'lgan yozuv bor (jurnal o'qilmasa ham true).
    bool Pending { get; }
}

public sealed class PolicyException(string message, Exception? inner = null) : Exception(message, inner);

// Jurnalning bir yozuvi (Go `journalEntry`). Previous null: qiymat yo'q edi. HKLM yozuvida Sid bo'sh.
public sealed record JournalEntry(string Root, string Key, string Name, uint? Previous, string Sid);

// Bloklash siyosati (Go `policy/journal.go`): avval jurnal, keyin qiymatlar; `policy-journal.json` Go formatida.
public sealed partial class PolicyJournal(IRegistry registry, string path) : IPolicy
{
    private const string UserSystem = @"Software\Microsoft\Windows\CurrentVersion\Policies\System";
    private const string UserExplorer = @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";
    private const string MachineSystem = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";

    private const string UserDesktop = @"Software\Microsoft\Windows\CurrentVersion\Policies\ActiveDesktop";

    private static readonly (bool Machine, string Key, string Name)[] LockValues =
    [
        (false, UserSystem, "DisableTaskMgr"),
        (false, UserSystem, "DisableLockWorkstation"),
        (false, UserSystem, "DisableChangePassword"),
        (false, UserExplorer, "NoLogoff"),
        (false, UserExplorer, "NoClose"),
        (true, MachineSystem, "HideFastUserSwitching"),
    ];

    // Oboi qulfi (`os.lockWallpaper`); bloklash qiymatlari bilan kesishmaydi.
    private static readonly (bool Machine, string Key, string Name)[] WallpaperValues =
    [
        (false, UserDesktop, "NoChangingWallPaper"),
        (false, UserSystem, "NoDispBackgroundPage"),
        (false, UserExplorer, "NoThemesTab"),
    ];

    private (bool Machine, string Key, string Name)[] _values = LockValues;

    // Har foydalanuvchiga alohida `wallpaper-<SID>.json` (`WallpaperLock`).
    public static PolicyJournal Wallpaper(IRegistry registry, string path) => new(registry, path) { _values = WallpaperValues };

    // Hamma qiymat userSid uchun hozir 1.
    public bool Applied(string userSid)
    {
        if (!IsValidSid(userSid)) throw new PolicyException("foydalanuvchi SID'i yaroqsiz");
        return _values.All(v => registry.Read(v.Machine ? "HKLM" : $@"HKU\{userSid}", v.Key, v.Name) == 1);
    }

    // SID reyestr yo'liga qo'shiladi: `\` yoki `..` bilan boshqa kalitga chiqib bo'lmasin.
    [GeneratedRegex(@"^S-1-[0-9]{1,15}(-[0-9]{1,10}){1,15}\z")]
    private static partial Regex SidShape();

    public static bool IsValidSid(string sid) => SidShape().IsMatch(sid);

    public bool Pending
    {
        get
        {
            try { return Load().Count > 0; }
            catch (Exception) { return true; }
        }
    }

    public void Apply(string userSid)
    {
        if (!IsValidSid(userSid)) throw new PolicyException("foydalanuvchi SID'i yaroqsiz");
        var journal = Load();
        var errors = new List<string>();
        // Boshqa foydalanuvchining qoldig'i avval tiklanadi (HKLM yozuvi hech kimniki emas).
        var count = journal.Count;
        journal = RestoreMatching(journal, e => e.Sid.Length != 0 && e.Sid != userSid, errors);
        if (journal.Count != count) Save(journal);

        var targets = _values.Select(v => v.Machine
            ? new JournalEntry("HKLM", v.Key, v.Name, null, "")
            : new JournalEntry($@"HKU\{userSid}", v.Key, v.Name, null, userSid)).ToList();
        var changed = false;
        foreach (var target in targets)
        {
            // Jurnalda bor qiymatning "oldingi" holati qayta yozilmaydi.
            if (journal.Any(e => e.Root == target.Root && e.Key == target.Key && e.Name == target.Name)) continue;
            uint? previous;
            try { previous = registry.Read(target.Root, target.Key, target.Name); }
            catch (Exception e) { throw new PolicyException($"{target.Name} o'qilmadi: {e.Message}", e); }
            journal.Add(target with { Previous = previous });
            changed = true;
        }
        if (changed) Save(journal);
        foreach (var target in targets)
            try { registry.Write(target.Root, target.Key, target.Name, 1); }
            catch (Exception e) { errors.Add($"{target.Name} yozilmadi: {e.Message}"); }
        Throw(errors);
    }

    // Tiklanmagan yozuvlar jurnalda qoladi; to'liq tiklansa fayl o'chadi.
    public void Restore()
    {
        var errors = new List<string>();
        Save(RestoreMatching(Load(), _ => true, errors));
        Throw(errors);
    }

    // Qat'iy o'qish: buzilgan yoki begona qiymatli jurnal "yo'q" deb o'qilmaydi va o'zgartirilmaydi.
    internal List<JournalEntry> Load()
    {
        try
        {
            if (HelperFiles.Read(path) is not { } raw) return [];
            using var json = JsonDocument.Parse(raw);
            var entries = new List<JournalEntry>();
            if (json.RootElement.ValueKind == JsonValueKind.Null) return entries;
            foreach (var item in json.RootElement.EnumerateArray())
            {
                var (root, key, name, previous, sid) = ("", "", "", default(uint?), "");
                foreach (var field in item.EnumerateObject())
                    switch (field.Name)
                    {
                        case "root": root = field.Value.GetString() ?? ""; break;
                        case "key": key = field.Value.GetString() ?? ""; break;
                        case "name": name = field.Value.GetString() ?? ""; break;
                        case "previous": previous = field.Value.ValueKind == JsonValueKind.Null ? null : field.Value.GetUInt32(); break;
                        case "sid": sid = field.Value.GetString() ?? ""; break;
                        default: throw new PolicyException("jurnalda noma'lum maydon");
                    }
                var entry = new JournalEntry(root, key, name, previous, sid);
                entries.Add(Allowed(entry) ? entry : throw new PolicyException($"jurnalning {entries.Count}-yozuvi yaroqsiz"));
            }
            return entries;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException or IOException or UnauthorizedAccessException)
        {
            throw new PolicyException($"{Path.GetFileName(path)} o'qilmadi: {e.Message}", e);
        }
    }

    // Atomik yozuv; bo'sh ro'yxat faylni o'chiradi.
    internal void Save(IReadOnlyList<JournalEntry> entries)
    {
        if (entries.Count == 0)
        {
            HelperFiles.Delete(path);
            return;
        }
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartArray();
            foreach (var entry in entries)
            {
                json.WriteStartObject();
                json.WriteString("root", entry.Root);
                json.WriteString("key", entry.Key);
                json.WriteString("name", entry.Name);
                if (entry.Previous is { } previous) json.WriteNumber("previous", previous);
                else json.WriteNull("previous");
                json.WriteString("sid", entry.Sid);
                json.WriteEndObject();
            }
            json.WriteEndArray();
        }
        HelperFiles.Write(path, buffer.ToArray());
    }

    // Faqat shu siyosatning qiymatlari: jurnalni kim yozgan bo'lmasin, Restore ixtiyoriy reyestr qiymatiga tegmaydi.
    private bool Allowed(JournalEntry e)
    {
        bool machine;
        if (e.Root == "HKLM") machine = true;
        else if (e.Root.StartsWith(@"HKU\", StringComparison.Ordinal) && IsValidSid(e.Root[4..])) machine = false;
        else return false;
        return e.Sid == (machine ? "" : e.Root[4..]) && _values.Any(v => v.Machine == machine &&
            string.Equals(v.Key, e.Key, StringComparison.OrdinalIgnoreCase) && string.Equals(v.Name, e.Name, StringComparison.OrdinalIgnoreCase));
    }

    private List<JournalEntry> RestoreMatching(List<JournalEntry> entries, Func<JournalEntry, bool> match, List<string> errors)
    {
        var remaining = new List<JournalEntry>();
        foreach (var e in entries)
        {
            if (!match(e))
            {
                remaining.Add(e);
                continue;
            }
            try
            {
                if (e.Previous is { } previous) registry.Write(e.Root, e.Key, e.Name, previous);
                else registry.Delete(e.Root, e.Key, e.Name);
            }
            catch (Exception x)
            {
                remaining.Add(e);
                errors.Add($"{e.Name} tiklanmadi: {x.Message}");
            }
        }
        return remaining;
    }

    private static void Throw(List<string> errors)
    {
        if (errors.Count > 0) throw new PolicyException(string.Join("; ", errors));
    }
}
