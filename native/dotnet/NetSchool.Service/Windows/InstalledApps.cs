using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// O'quvchi ko'radigan dasturlar: Start menyusi va ish stoli yorliqlari, so'ng Uninstall ro'yxati (mashina va kirgan foydalanuvchilar).
[SupportedOSPlatform("windows")]
internal sealed class InstalledApps(string directory) : IInstalledApps
{
    private const string UninstallKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
    private const int MaxShortcuts = 1_000, MaxUninstall = 1_000, MaxProfiles = 30, MaxShortcutBytes = 1 << 20;
    // Kattaroq faylning imzosi o'qilmaydi: butun fayl hash qilinadi.
    private const long MaxFileBytes = 1L << 29;

    // Nashriyot satri faqat Windows'ning o'zidan: sertifikatdan yasalgan satr mos kelmasa qoida jim ishlamasdi. Home'da cmdlet
    // yo'q: natija bo'sh. Fayllar ro'yxati NETSCHOOL_IN faylida, skriptga hech narsa qo'shilmaydi. "$path" qo'shtirnoqda: Get-Content
    // satriga xossalar ilashgan, PowerShell 5.1 uni JSON'da satr emas, obyekt qilib yozadi.
    internal const string Script = "$ErrorActionPreference = 'Stop'\n" +
        "$ProgressPreference = 'SilentlyContinue'\n" +
        "trap { Write-Error -ErrorRecord $_ -ErrorAction Continue; exit 1 }\n" +
        "$all = @()\n" +
        "if (Get-Command Get-AppLockerFileInformation -ErrorAction SilentlyContinue) {\n" +
        "  $all = @(foreach ($path in (Get-Content -LiteralPath $env:NETSCHOOL_IN -Encoding UTF8)) {\n" +
        "    try { $info = Get-AppLockerFileInformation -Path $path } catch { continue }\n" +
        "    $info | Select-Object @{ n = 'Path'; e = { \"$path\" } }, @{ n = 'Publisher'; e = { $_.Publisher.PublisherName } },\n" +
        "      @{ n = 'Product'; e = { $_.Publisher.ProductName } }\n" +
        "  })\n" +
        "}\n" +
        "Set-Content -LiteralPath $env:NETSCHOOL_OUT -Encoding UTF8 -Value (ConvertTo-Json -InputObject $all -Compress)";

    private static readonly string Windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
    private static readonly string ProgramData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);

    public static IReadOnlyList<string> ProgramFiles =>
        [Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86)];
    // Windows'ning o'z vositalari va o'rnatgichlar nusxasi dasturlar ro'yxatini to'ldirib yubormasin.
    public static IReadOnlyList<string> Skip => [Windows, Path.Combine(ProgramData, "Package Cache")];

    public IReadOnlyList<AppFile> Find()
    {
        var found = new List<AppFile>();
        // Yorliqlardagi yo'l tizimning ANSI kod sahifasida (kirill nomli profil).
        var ansi = CodePagesEncodingProvider.Instance.GetEncoding(0) ?? Encoding.Latin1;
        foreach (var link in Shortcuts().Take(MaxShortcuts))
            Quietly(() =>
            {
                if (new FileInfo(link).Length <= MaxShortcutBytes && AppList.ShortcutTarget(File.ReadAllBytes(link), ansi) is { } target)
                    Add(found, Path.GetFileNameWithoutExtension(link), target);
            });
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
            Uninstall(found, machine, UninstallKey);
        }
        using var users = RegistryKey.OpenBaseKey(RegistryHive.Users, RegistryView.Registry64);
        foreach (var sid in users.GetSubKeyNames().Where(PolicyJournal.IsValidSid)) Quietly(() => Uninstall(found, users, $@"{sid}\{UninstallKey}"));
        return found;
    }

    public IReadOnlyList<AppSignature> Signatures(IReadOnlyList<string> paths, CancellationToken stop)
    {
        using var json = JsonDocument.Parse(AppLockerBridge.RunScript(directory, "apps", Script, string.Join("\r\n", paths), stop));
        return json.RootElement.EnumerateArray()
            .Select(item => new AppSignature(AppLockerBridge.Text(item, "Path"), AppLockerBridge.Text(item, "Publisher"), AppLockerBridge.Text(item, "Product")))
            .DistinctBy(s => s.Path, StringComparer.OrdinalIgnoreCase).ToList();
    }

    private static IEnumerable<string> Shortcuts()
    {
        const string programs = @"Microsoft\Windows\Start Menu\Programs";
        var folders = new List<(string Path, bool Deep)>
        {
            (Path.Combine(ProgramData, programs), true), (Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory), false),
        };
        foreach (var profile in Profiles().Take(MaxProfiles))
        {
            folders.Add((Path.Combine(profile, @"AppData\Roaming", programs), true));
            folders.Add((Path.Combine(profile, "Desktop"), false));
        }
        // Ildizning o'zi havola bo'lsa ochilmaydi: u tarmoqqa ko'rsatishi mumkin (AttributesToSkip ildizga tegishli emas).
        return folders.Where(f => new DirectoryInfo(f.Path) is { Exists: true } d && !d.Attributes.HasFlag(FileAttributes.ReparsePoint)).SelectMany(f => Directory.EnumerateFiles(f.Path, "*.lnk", new EnumerationOptions
        {
            RecurseSubdirectories = f.Deep, MaxRecursionDepth = 4, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.ReparsePoint,
        }));
    }

    private static IEnumerable<string> Profiles()
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var list = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList");
        foreach (var sid in list?.GetSubKeyNames().Where(PolicyJournal.IsValidSid) ?? [])
        {
            using var profile = list!.OpenSubKey(sid);
            if (profile?.GetValue("ProfileImagePath") is string path && AppList.IsLocal(path)) yield return path;
        }
    }

    private static void Uninstall(List<AppFile> found, RegistryKey root, string path)
    {
        using var list = root.OpenSubKey(path);
        foreach (var name in (list?.GetSubKeyNames() ?? []).Take(MaxUninstall))
            Quietly(() =>
            {
                using var entry = list!.OpenSubKey(name);
                // Yashirin qismlar va yangilanishlar "Dasturlar va komponentlar" oynasida ham ko'rinmaydi.
                if (entry == null || entry.GetValue("SystemComponent") is 1 || entry.GetValue("ParentKeyName") != null) return;
                if (entry.GetValue("DisplayName") is string { Length: <= 1_000 } title &&
                    AppList.UninstallPath(entry.GetValue("DisplayIcon") as string, entry.GetValue("InstallLocation") as string, Windows) is { } target)
                    Add(found, title, target);
            });
    }

    private static void Add(List<AppFile> found, string name, string path)
    {
        if (new DriveInfo(path[..3]).DriveType != DriveType.Fixed) return;
        var file = new FileInfo(path);
        if (file.Exists ? file.Length <= MaxFileBytes : Directory.Exists(path))
            found.Add(new(name, file.FullName, file.Exists ? $"{file.Length}:{file.LastWriteTimeUtc.Ticks}" : ""));
    }

    // Bitta o'qilmagan yozuv butun ro'yxatni yiqitmasin.
    private static void Quietly(Action read)
    {
        try { read(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException or ArgumentException or NotSupportedException) { }
    }
}
