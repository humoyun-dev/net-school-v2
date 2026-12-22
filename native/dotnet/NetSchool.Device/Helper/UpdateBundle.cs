using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

namespace NetSchool.Device.Helper;

// O'zini yangilash (ADR 0021, Go `update`). Paket: `NSUPDATE1\n<manifest JSON>\n<base64 imzo>\n<zip>`
// (apps/companion/scripts/bundle.mjs); zip ichida faqat talaba MSI. Ochiq kalit va tartib raqami xizmatga yig'ishda
// qo'yiladi (Go `-ldflags -X`), shuning uchun hub egallansa ham begona paket o'rnatilmaydi.
public sealed record UpdateManifest(string Version, long Sequence, long Size, string Sha256);

public sealed class UpdateRefusedException(string code) : Exception($"yangilanish rad etildi: {code}")
{
    public string Code => code;
}

// Hozir o'rnatilmaydi (dars boshlangan yoki amal bekor qilingan): urinish sanalmaydi, keyin qayta.
public sealed class UpdateDeferredException() : Exception("yangilanish keyinga qoldirildi");

public static class UpdateBundle
{
    public const string PackageName = "NetSchool-Student.msi";
    private const int MaxLine = 4096;
    private const long MaxPackage = 1L << 31;

    // Imzo, maqsad, arxitektura, OS, tartib raqami va zip butunligi. `Offset`: zip boshlanishi.
    public static (UpdateManifest Manifest, long Offset) Verify(Stream file, byte[] publicKey, long own, string arch)
    {
        static UpdateRefusedException Refused(string code) => new(code);
        var lines = new byte[3][];
        for (var i = 0; i < lines.Length; i++) lines[i] = Line(file) ?? throw Refused("bad_signature");
        var offset = file.Position;
        // Imzo JSON o'qilishidan OLDIN, aynan shu baytlar ustida.
        if (!lines[0].AsSpan().SequenceEqual("NSUPDATE1"u8) || !Signed(publicKey, lines[1], lines[2])) throw Refused("bad_signature");

        UpdateManifest manifest;
        string purpose, target, os;
        try
        {
            using var json = JsonDocument.Parse(lines[1]);
            var m = json.RootElement;
            purpose = m.GetProperty("purpose").GetString() ?? "";
            target = m.GetProperty("arch").GetString() ?? "";
            os = m.TryGetProperty("os", out var o) ? o.GetString() ?? "" : "";
            manifest = new(m.GetProperty("version").GetString() ?? "", m.GetProperty("sequence").GetInt64(),
                m.GetProperty("size").GetInt64(), m.GetProperty("sha256").GetString() ?? "");
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw Refused("bad_signature");
        }
        if (purpose != "netschool-companion-update") throw Refused("bad_signature");
        if (target != arch) throw Refused("wrong_arch");
        // `os` yo'q: eski paket, Windows.
        if (os is not ("" or "windows")) throw Refused("wrong_os");
        // Eski (zaifligi bo'lgan) imzoli paketni qayta tarqatib bo'lmaydi.
        if (manifest.Sequence <= own) throw Refused("not_newer");
        if (file.Length - offset != manifest.Size || Convert.ToHexStringLower(SHA256.HashData(file)) != manifest.Sha256)
            throw Refused("checksum_mismatch");
        return (manifest, offset);
    }

    // Zip'da aynan bitta yozuv bo'ladi: nomi qat'iy, shuning uchun yo'l va havola tekshiruvi kerak emas. Boshqasi
    // (masalan, Go helper paketi) `bad_package`.
    public static void ExtractPackage(Stream file, long offset, string target)
    {
        var zipPath = target + ".zip";
        var part = target + ".part";
        try
        {
            file.Position = offset;
            using (var copy = new FileStream(zipPath, FileMode.Create, FileAccess.Write, FileShare.None)) file.CopyTo(copy);
            using (var zip = ZipFile.OpenRead(zipPath))
            {
                if (zip.Entries is not [var entry] || entry.FullName != PackageName || entry.Length > MaxPackage)
                    throw new UpdateRefusedException("bad_package");
                using var from = entry.Open();
                using var to = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None);
                var buffer = new byte[128 * 1024];
                long total = 0;
                int read;
                while ((read = from.Read(buffer)) > 0)
                {
                    if ((total += read) > MaxPackage) throw new UpdateRefusedException("bad_package");
                    to.Write(buffer, 0, read);
                }
                to.Flush(true);
            }
            File.Move(part, target, overwrite: true);
        }
        catch (InvalidDataException) { throw new UpdateRefusedException("bad_package"); }
        finally
        {
            File.Delete(zipPath);
            File.Delete(part);
        }
    }

    private static byte[]? Line(Stream stream)
    {
        var line = new MemoryStream();
        while (line.Length <= MaxLine)
        {
            var b = stream.ReadByte();
            if (b < 0) return null;
            if (b == '\n') return line.ToArray();
            line.WriteByte((byte)b);
        }
        return null;
    }

    private static bool Signed(byte[] publicKey, byte[] manifest, byte[] signature)
    {
        var raw = new byte[64];
        if (!Convert.TryFromBase64String(Encoding.ASCII.GetString(signature), raw, out var length) || length != raw.Length) return false;
        var verifier = new Ed25519Signer();
        verifier.Init(false, new Ed25519PublicKeyParameters(publicKey, 0));
        verifier.BlockUpdate(manifest, 0, manifest.Length);
        return verifier.VerifySignature(raw);
    }
}

// MSI bazasidan o'qiladigan, o'rnatishdan oldin tekshiriladigan qiymatlar (`Sequence` yo'q bo'lsa 0).
public sealed record PackageFacts(string UpgradeCode, bool PerMachine, long Sequence);

public interface IUpdateHost
{
    PackageFacts Probe(string msi);
    // Qat'iy drayverni (`update-driver.ps1`) Task Scheduler'da ro'yxatga olib boshlaydi.
    Task LaunchAsync();
}

// `plan.json`: xizmat va drayver o'rtasidagi yagona holat. Phase: install → [reboot →] confirm → done | rollback → rolled_back.
// `DeviceOnline`: yangilanishdan oldin qurilma heartbeat'i o'tayotgan edi, shuning uchun yangi xizmatda ham shart.
// O'rnatish yiqilsa ham rollback: elektr uzilgan yangilashda eski xizmat allaqachon olingan bo'lishi mumkin.
public sealed record UpdatePlan(string Id, long Sequence, long Previous, string Phase, bool DeviceOnline = false);

[JsonSerializable(typeof(UpdatePlan))]
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
internal sealed partial class UpdateJson : JsonSerializerContext;

// Yangilanish holati. MSI ni xizmat emas, drayver o'rnatadi: u xizmat almashtirilganda ham, elektr uzilishidan keyin ham
// davom etadi va yangi xizmat 3 daqiqada hubga yetmasa saqlangan N−1 MSI ni qaytaradi.
// `directory` faqat SYSTEM/Administrators yozadigan katalog, uni `prepare` tayyorlaydi. `deviceOnline`: qurilma agentining
// heartbeat'i hozir o'tyaptimi. Yangilanishdan oldin o'tgan bo'lsa, keyin ham o'tmaguncha tasdiqlanmaydi; oldin ham o'tmagan
// (buzilgan profil, hub rad etgan) kompyuterda helperning o'zi yetarli.
public sealed class SelfUpdate(string directory, byte[]? publicKey, long sequence, string arch, IUpdateHost host, IClock clock,
    Action? prepare = null, Action<string>? log = null, Func<bool>? deviceOnline = null)
{
    public const string Family = "{A0AF4B52-604D-4CE8-BAEE-00CE3F927D38}";
    // Drayver shuncha vaqtda yakuniy holat yozmasa (vazifa o'chirilgan), natija ishlayotgan versiyadan aniqlanadi.
    private const long StaleMs = 2 * 60 * 60_000;
    private long? _seenAt;

    // Kalitsiz (dev) yig'ilgan xizmat o'zini yangilamaydi va `update` ni e'lon qilmaydi.
    public bool Supported => publicKey is { Length: 32 } && sequence > 0;
    private string PlanFile => Path.Combine(directory, "plan.json");
    private string AliveFile => Path.Combine(directory, "alive");
    public string Package(long number) => Path.Combine(directory, "msi", $"{number}.msi");

    public UpdatePlan? Plan() => JsonFile.Read(PlanFile, UpdateJson.Default.UpdatePlan);

    // null: drayver ishga tushdi, natijani `Finished` beradi.
    public async Task<SoftwareResult?> ApplyAsync(string id, string bundle, Func<Task<bool>> stillWanted)
    {
        static SoftwareResult Failed(string code) => new(SoftwareResult.Failed, code);
        if (!Supported) return Failed("not_supported");
        if (Plan() != null) throw new UpdateDeferredException();

        UpdateManifest manifest;
        string package;
        using (var file = new FileStream(bundle, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            try
            {
                (manifest, var offset) = UpdateBundle.Verify(file, publicKey!, sequence, arch);
                // Avval katalog himoyalanadi: ishonchsiz (oldindan yaratilgan) katalogdagi "N−1" bilan birga chetga olinadi.
                prepare?.Invoke();
                // Qaytish nuqtasisiz yangilanmaydi: buzilgan reliz kompyuterni boshqaruvsiz qoldirardi.
                if (!File.Exists(Package(sequence))) return Failed("no_rollback_package");
                package = Package(manifest.Sequence);
                UpdateBundle.ExtractPackage(file, offset, package);
            }
            catch (UpdateRefusedException e) { return Failed(e.Code); }
        }
        PackageFacts? facts = null;
        try { facts = host.Probe(package); }
        catch (Exception e) { log?.Invoke($"yangilanish MSI si o'qilmadi: {e.Message}"); }
        // Paket ichidagi raqam manifestnikidan farq qilsa yangi xizmat o'zini boshqa raqam bilan bildirib, har safar qaytarilardi.
        if (facts is not { PerMachine: true } || !string.Equals(facts.UpgradeCode, Family, StringComparison.OrdinalIgnoreCase) ||
            facts.Sequence != manifest.Sequence)
        {
            File.Delete(package);
            return Failed("bad_package");
        }
        // Yuklash davomida dars boshlangan yoki amal bekor qilingan bo'lishi mumkin.
        if (!await stillWanted())
        {
            File.Delete(package);
            throw new UpdateDeferredException();
        }
        JsonFile.Write(PlanFile, new UpdatePlan(id, manifest.Sequence, sequence, "install", deviceOnline?.Invoke() == true),
            UpdateJson.Default.UpdatePlan);
        try { await host.LaunchAsync(); }
        catch (Exception e)
        {
            log?.Invoke($"yangilanish drayveri ishga tushmadi: {e.Message}");
            Clear();
            return Failed("install_failed");
        }
        return null;
    }

    public (string Id, SoftwareResult Result)? Finished()
    {
        if (Plan() is not { } plan)
        {
            _seenAt = null;
            return null;
        }
        SoftwareResult? result = plan.Phase switch
        {
            "done" => new(SoftwareResult.Done),
            "rolled_back" => new(SoftwareResult.Failed, "rolled_back"),
            _ => null,
        };
        if (result == null)
        {
            // Qaytish bajarilmaguncha (drayver har yonishda qayta urinadi) va qayta yuklash kutilayotganda (3010: ishlayotgani
            // hali yakuniy fayllar emas) hech narsa hal qilinmaydi va o'chirilmaydi: aks holda buzilgan reliz "done" deb
            // yozilib, N−1 paketi o'chirilardi.
            if (plan.Phase is "rollback" or "reboot") return null;
            if (clock.MonotonicMs - (_seenAt ??= clock.MonotonicMs) < StaleMs) return null;
            // Drayver yo'qolganda ham shart o'sha.
            if (plan.Sequence == sequence && plan.DeviceOnline && deviceOnline?.Invoke() == false) return null;
            result = plan.Sequence == sequence ? new(SoftwareResult.Done) : new(SoftwareResult.Failed, "rolled_back");
        }
        return (plan.Id, result);
    }

    // Natija jurnalga yozilgach: reja va ishlayotgan versiyadan boshqa paketlar o'chadi.
    public void Clear()
    {
        _seenAt = null;
        File.Delete(PlanFile);
        File.Delete(AliveFile);
        var packages = Path.Combine(directory, "msi");
        if (!Directory.Exists(packages)) return;
        foreach (var file in Directory.EnumerateFiles(packages))
            if (!string.Equals(file, Package(sequence), StringComparison.OrdinalIgnoreCase)) File.Delete(file);
    }

    // Yangi xizmat hubga yetdi: drayver shuni kutadi. Raqam har kimnikida o'ziniki (yig'ilgan).
    public void Alive()
    {
        if (!Supported || Plan() is not { Phase: "install" or "confirm" } plan || plan.Sequence != sequence) return;
        if (plan.DeviceOnline && deviceOnline?.Invoke() == false) return;
        var text = sequence.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (HelperFiles.Read(AliveFile) is { } old && Encoding.ASCII.GetString(old) == text) return;
        HelperFiles.Write(AliveFile, Encoding.ASCII.GetBytes(text));
    }

    // O'rnatilgan paketning nusxasi: keyingi yangilanishning qaytish nuqtasi (N−1). Windows Installer keshidagi nusxada CAB
    // bo'lmasligi mumkin, shuning uchun o'rnatish manbasi (`[OriginalDatabase]`) o'chmasidan oldin ochiladi (`source`).
    public void Keep(Stream source)
    {
        if (!Supported) return;
        // Himoya tekshiruvdan oldin: ishonchsiz katalogdagi "saqlangan" fayl hisobga olinmaydi.
        prepare?.Invoke();
        if (File.Exists(Package(sequence))) return;
        Directory.CreateDirectory(Path.GetDirectoryName(Package(sequence))!);
        var part = Package(sequence) + ".part";
        using (var copy = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            source.CopyTo(copy);
            copy.Flush(true);
        }
        if (host.Probe(part) is { PerMachine: true } facts && facts.Sequence == sequence &&
            string.Equals(facts.UpgradeCode, Family, StringComparison.OrdinalIgnoreCase))
            File.Move(part, Package(sequence), overwrite: true);
        else File.Delete(part);
    }

    // Drayver matni o'zgarmas: unga hubdan kelgan hech narsa qo'shilmaydi.
    public static string DriverScript()
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("NetSchool.Device.update-driver.ps1")!;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
