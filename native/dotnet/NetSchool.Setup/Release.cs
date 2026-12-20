using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

namespace NetSchool.Setup;

internal sealed record Release(string Version, string ProductCode, Dictionary<string, string> Files,
    Dictionary<string, string> Artifacts)
{
    internal const string MsiName = "NetSchool-Teacher.msi";
    private static Assembly Bundle => typeof(Release).Assembly;
    internal static string Metadata(string key) => Bundle.GetCustomAttributes<AssemblyMetadataAttribute>()
        .Single(a => a.Key == key).Value ?? "";

    private static Stream Resource(string name) =>
        Bundle.GetManifestResourceStream(name) ?? throw new InvalidDataException($"Ichki fayl topilmadi: {name}");

    internal static Release Read()
    {
        using var source = Resource("Release.json");
        var release = JsonSerializer.Deserialize<Release>(source, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Ichki manifest bo‘sh.");
        if (!Guid.TryParseExact(release.ProductCode, "B", out _) || !System.Version.TryParse(release.Version, out _) ||
            !release.Files.ContainsKey("NetSchool.Teacher.exe") || !release.Files.ContainsKey("NetSchool.Media.exe"))
            throw new InvalidDataException("O‘qituvchi manifesti yaroqsiz.");
        return release;
    }

    internal FileStream ExtractAndLock(string path)
    {
        using (var source = Resource("Teacher.msi"))
        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            source.CopyTo(output);

        var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        try
        {
            string actual = Convert.ToHexString(SHA256.HashData(file));
            if (!actual.Equals(Artifacts[MsiName], StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Chiqarilgan MSI xeshi mos kelmadi.");
            file.Position = 0;
            Console.WriteLine($"MSI SHA-256: {actual}");
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    internal void CheckFiles()
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "NetSchool Teacher") + Path.DirectorySeparatorChar;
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
