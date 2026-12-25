using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

namespace NetSchool.Setup;

internal sealed record Release(string Version, string ProductCode, Dictionary<string, string> Files,
    Dictionary<string, string> Artifacts)
{
    private static Assembly Bundle => typeof(Release).Assembly;
    internal static string Metadata(string key) => Bundle.GetCustomAttributes<AssemblyMetadataAttribute>()
        .Single(a => a.Key == key).Value ?? "";

    // Shu hub uchun yig'ilgan Setup ichidagi manzil va sertifikat (yo'q bo'lsa bo'sh va null).
    internal static string Hub => Metadata("Hub");

    // Sertifikat faqat o'zining hubiga ishlatiladi: qo'lda boshqa manzil yozilsa u ishonchli deb qo'shilmaydi.
    internal static byte[]? HubCa(string? hub)
    {
        if (!SetupOptions.SameHub(hub, Hub)) return null;
        using var source = Bundle.GetManifestResourceStream("hub-ca.pem");
        if (source == null) return null;
        using var copy = new MemoryStream();
        source.CopyTo(copy);
        return copy.ToArray();
    }

    private static Stream Resource(string name) =>
        Bundle.GetManifestResourceStream(name) ?? throw new InvalidDataException($"Ichki fayl topilmadi: {name}");

    internal static Release Read()
    {
        using var source = Resource("Release.json");
        var release = JsonSerializer.Deserialize<Release>(source, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Ichki manifest bo‘sh.");
        if (!Guid.TryParseExact(release.ProductCode, "B", out _) || !System.Version.TryParse(release.Version, out _) ||
            release.Files == null || !PackageRole.RequiredFiles.All(release.Files.ContainsKey) ||
            release.Artifacts == null || !release.Artifacts.ContainsKey(PackageRole.MsiName))
            throw new InvalidDataException($"{PackageRole.Product} manifesti yaroqsiz.");
        foreach (var (relative, hash) in release.Files)
        {
            if (relative.Split('/').Any(part => part.Length == 0 || part.EndsWith('.') || part.EndsWith(' ') ||
                    part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) ||
                hash is not { Length: 64 } || !hash.All(char.IsAsciiHexDigit))
                throw new InvalidDataException("Ichki manifestda fayl yo‘li yoki SHA-256 xeshi yaroqsiz.");
        }
        return release;
    }

    internal FileStream ExtractAndLock(string path)
    {
        using (var source = Resource(PackageRole.Resource))
        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            source.CopyTo(output);
#if STUDENT_SETUP
        if (Program.IsAdministrator()) PrivateStage.OwnByAdministrators(path);
#endif

        var file = PrivateStage.LockMsi(path);
        try
        {
            string actual = Convert.ToHexString(SHA256.HashData(file));
            if (!actual.Equals(Artifacts[PackageRole.MsiName], StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Chiqarilgan MSI xeshi mos kelmadi.");
            file.Position = 0;
            Console.WriteLine($"MSI SHA-256: {actual}");
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    internal void CheckFiles()
    {
        var root = PackageRole.InstallRoot + Path.DirectorySeparatorChar;
        foreach (var (relative, expected) in Files)
        {
            var path = Path.GetFullPath(Path.Combine(root, relative));
            if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Manifestda begona yo‘l bor.");
            using var file = File.OpenRead(path);
            if (!Convert.ToHexString(SHA256.HashData(file)).Equals(expected, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException($"O‘rnatilgan fayl xeshi mos kelmadi: {relative}");
        }
    }
}
