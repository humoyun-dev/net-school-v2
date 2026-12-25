using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.ServiceProcess;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go `applocker/system_windows.go`: MDM bridge (`root\cimv2\mdm\dmmap`) qat'iy matnli PowerShell skriptlari bilan (faqat SYSTEM
// ishlay oladi). Skriptga hubdan hech narsa qo'shilmaydi: ma'lumot faqat helper katalogidagi fayl va muhit o'zgaruvchilari orqali.
// `stop` bekor qilinsa (xizmat to'xtayapti) ishlayotgan PowerShell o'ldiriladi.
[SupportedOSPlatform("windows")]
internal sealed partial class AppLockerBridge(string directory, CancellationToken stop) : IAppLockerSystem
{
    private const string AppId = "AppIDSvc";
    // `Get-AppxPackage -AllUsers` sekin bo'lishi mumkin.
    private static readonly TimeSpan ScriptTimeout = TimeSpan.FromMinutes(2), StartWait = TimeSpan.FromSeconds(15);

    // Skriptlar Go bilan bayt-bayt bir xil (ServiceCheck solishtiradi). Faqat cmdlet'lar: Script kolleksiyasi amalda bo'lganda
    // ConstrainedLanguage'da ham ishlashi kerak.
    internal static readonly string Prelude =
        "$ErrorActionPreference = 'Stop'\n" +
        "$ProgressPreference = 'SilentlyContinue'\n" +
        "trap { Write-Error -ErrorRecord $_ -ErrorAction Continue; exit 1 }\n" +
        "$ns = 'root\\cimv2\\mdm\\dmmap'\n" +
        "$parent = '" + AppLockerRules.ParentId + "'\n" +
        "$classes = " + string.Join(", ", AppLockerRules.Collections.Select(c => $"'{c.Class}'")) + "\n";

    internal const string ScriptInstances = "$all = @(foreach ($c in $classes) {\n" +
        "  Get-CimInstance -Namespace $ns -ClassName $c | Select-Object @{ n = 'Class'; e = { $c } }, ParentID, InstanceID, Policy\n" +
        "})\n" +
        "Set-Content -LiteralPath $env:NETSCHOOL_OUT -Encoding UTF8 -Value (ConvertTo-Json -InputObject $all -Compress)";
    internal const string ScriptWrite = "$policy = Get-Content -LiteralPath $env:NETSCHOOL_IN -Raw -Encoding UTF8\n" +
        "Get-CimInstance -Namespace $ns -ClassName $env:NETSCHOOL_CLASS |\n" +
        "  Where-Object { $_.ParentID -eq $parent -and $_.InstanceID -eq $env:NETSCHOOL_ID } | Remove-CimInstance\n" +
        "New-CimInstance -Namespace $ns -ClassName $env:NETSCHOOL_CLASS -Property @{\n" +
        "  ParentID = $parent; InstanceID = $env:NETSCHOOL_ID; Policy = $policy } | Out-Null";
    internal const string ScriptRemove = "foreach ($c in $classes) {\n" +
        "  Get-CimInstance -Namespace $ns -ClassName $c | Where-Object { $_.ParentID -eq $parent } | Remove-CimInstance\n" +
        "}";
    internal const string ScriptPackages = "$all = @(Get-AppxPackage -AllUsers | Select-Object Publisher, Name)\n" +
        "Set-Content -LiteralPath $env:NETSCHOOL_OUT -Encoding UTF8 -Value (ConvertTo-Json -InputObject $all -Compress)";

    public int Build() => Environment.OSVersion.Version.Build;

    public bool DomainJoined() => IsDomainJoined();

    // Faqat klassik domen (Entra'ga ulanish bu yerda ko'rinmaydi).
    internal static bool IsDomainJoined()
    {
        var error = NetGetJoinInformation(null, out var name, out var status);
        if (error != 0) throw new Win32Exception(error, "domen holati o'qilmadi");
        NetApiBufferFree(name);
        return status == 3 /* NetSetupDomainName */;
    }

    // Kolleksiya kalitlari (Exe, Msi, ...) ostidagi har kalit — qoida.
    public bool SrpV2Rules()
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var srp = machine.OpenSubKey(@"SOFTWARE\Policies\Microsoft\Windows\SrpV2");
        if (srp == null) return false;
        foreach (var name in srp.GetSubKeyNames())
        {
            using var collection = srp.OpenSubKey(name) ?? throw new IOException($@"SrpV2\{name} o'qilmadi");
            if (collection.SubKeyCount > 0) return true;
        }
        return false;
    }

    public IReadOnlyList<AppLockerInstance> Instances() => RunJson(ScriptInstances,
        item => new AppLockerInstance(Text(item, "Class"), Text(item, "ParentID"), Text(item, "InstanceID"), Text(item, "Policy")));

    public void Write(string instanceId, string policy)
    {
        var cim = AppLockerRules.ClassOf(instanceId) ?? throw new ArgumentException($"noma'lum kolleksiya: {instanceId}");
        Run(ScriptWrite, policy, new() { ["NETSCHOOL_CLASS"] = cim, ["NETSCHOOL_ID"] = instanceId });
    }

    public void RemoveOurs() => Run(ScriptRemove, "");

    public int PolicyFiles()
    {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "AppLocker", "MDM");
        try { return Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories).Count(); }
        catch (DirectoryNotFoundException) { return 0; }
    }

    public IReadOnlyList<AppxPackage> Packages() => RunJson(ScriptPackages, item => new AppxPackage(Text(item, "Publisher"), Text(item, "Name")));

    public (uint StartType, bool Running) Service()
    {
        using var service = new ServiceController(AppId);
        return ((uint)service.StartType, service.Status == ServiceControllerStatus.Running);
    }

    public void StartService()
    {
        using var service = new ServiceController(AppId);
        if (service.StartType != ServiceStartMode.Automatic) SetStartType((uint)ServiceStartMode.Automatic);
        service.Refresh();
        if (service.Status == ServiceControllerStatus.Running) return;
        if (service.Status != ServiceControllerStatus.StartPending) service.Start();
        service.WaitForStatus(ServiceControllerStatus.Running, StartWait);
    }

    // SCM rad etsa (spike: admin'ga ham, SYSTEM vazifasiga ham) registry'dagi Start qiymati sinaladi.
    public void RestoreService(uint startType)
    {
        if (startType is < 2 or > 4) throw new ArgumentOutOfRangeException(nameof(startType), $"{AppId} start turi yaroqsiz: {startType}");
        try { SetStartType(startType); }
        catch (Win32Exception e)
        {
            try
            {
                using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
                using var key = machine.OpenSubKey($@"SYSTEM\CurrentControlSet\Services\{AppId}", writable: true)
                    ?? throw new IOException($"{AppId} registry kaliti yo'q");
                key.SetValue("Start", (int)startType, RegistryValueKind.DWord);
            }
            catch (Exception registry) when (registry is IOException or UnauthorizedAccessException or System.Security.SecurityException)
            {
                throw new IOException($"{e.Message}; registry Start: {registry.Message}", e);
            }
        }
    }

    private static void SetStartType(uint startType)
    {
        using var service = Scm.OpenService(AppId, 0x0002 /* SERVICE_CHANGE_CONFIG */);
        const uint noChange = 0xFFFF_FFFF;
        if (!ChangeServiceConfigW(service, noChange, startType, noChange, null, null, 0, null, null, null, null))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{AppId} start turi o'zgartirilmadi");
    }

    internal static string Text(JsonElement item, string name) =>
        item.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString()! : "";

    private List<T> RunJson<T>(string script, Func<JsonElement, T> item)
    {
        using var json = JsonDocument.Parse(Run(script, ""));
        return json.RootElement.EnumerateArray().Select(item).ToList();
    }

    private byte[] Run(string script, string input, Dictionary<string, string>? environment = null) =>
        RunScript(directory, "applocker", Prelude + script, input, stop, environment);

    // System32 dagi powershell.exe (mutlaq yo'l). Natija NETSCHOOL_OUT faylidan (stdout kodlash sahifasiga bog'liq). `name` — fayllar
    // nomi: bir vaqtda yuradigan boshqa skript bizning kirish/chiqish faylimizni bosmasin.
    internal static byte[] RunScript(string directory, string name, string script, string input, CancellationToken stop, Dictionary<string, string>? environment = null)
    {
        var (source, target) = (Path.Combine(directory, name + "-in.txt"), Path.Combine(directory, name + "-out.json"));
        var program = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        environment ??= [];
        (environment["NETSCHOOL_IN"], environment["NETSCHOOL_OUT"]) = (source, target);
        try
        {
            File.Delete(target);
            File.WriteAllBytes(source, Encoding.UTF8.GetBytes(input));
            FixedProcess.RunAsync(program, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(script))],
                ScriptTimeout, stop, environment).GetAwaiter().GetResult();
            byte[] raw;
            try { raw = File.ReadAllBytes(target); }
            catch (FileNotFoundException) { return []; }
            // Windows PowerShell 5.1 UTF-8 ni BOM bilan yozadi.
            return raw.AsSpan().StartsWith((ReadOnlySpan<byte>)[0xEF, 0xBB, 0xBF]) ? raw[3..] : raw;
        }
        finally
        {
            File.Delete(source);
            File.Delete(target);
        }
    }

    [LibraryImport("netapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int NetGetJoinInformation(string? server, out nint name, out int status);

    [LibraryImport("netapi32.dll")]
    private static partial int NetApiBufferFree(nint buffer);

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ChangeServiceConfigW(ServiceHandle service, uint type, uint start, uint error, string? path, string? group, nint tag,
        string? dependencies, string? account, string? password, string? displayName);
}
