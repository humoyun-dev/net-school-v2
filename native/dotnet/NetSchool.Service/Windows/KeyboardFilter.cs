using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.RegularExpressions;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Windows Keyboard Filter (Go `cad/kbfilter_windows.go`): Ctrl+Alt+Del va Win+L WMI `WEKF_PredefinedKey` orqali, qat'iy PowerShell
// skriptlari bilan. Faqat LocalSystem o'zgartira oladi. Filtr administratorlarga ta'sir qilmaydigan sukut sozlamasi o'zgartirilmaydi.
internal sealed partial class KeyboardFilter(Func<(bool Installed, bool Running)> service, Func<string, CancellationToken, Task<string>> run) : IKeyboardFilter
{
    private const string Service = "MsKeyboardFilter";

    // Skriptlar konstanta: hubdan yoki foydalanuvchidan kelgan hech narsa qo'shilmaydi. Go bilan bayt-bayt bir xil.
    internal const string ScriptFeatureState = "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; "
        + "$f = Get-WindowsOptionalFeature -Online -FeatureName Client-KeyboardFilter; [string]$f.State";
    internal const string ScriptBlock = "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; $ns = 'root\\standardcimv2\\embedded'; "
        + "foreach ($id in 'Ctrl+Alt+Del', 'Win+L') { $k = Get-WmiObject -Namespace $ns -Class WEKF_PredefinedKey | Where-Object { $_.Id -eq $id }; "
        + "if (-not $k) { throw ('not found: ' + $id) }; $k.Enabled = $true; $null = $k.Put(); "
        + "$v = Get-WmiObject -Namespace $ns -Class WEKF_PredefinedKey | Where-Object { $_.Id -eq $id }; if (-not $v.Enabled) { throw ('not enabled: ' + $id) } }";
    internal const string ScriptUnblock = "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; $ns = 'root\\standardcimv2\\embedded'; "
        + "foreach ($id in 'Ctrl+Alt+Del', 'Win+L') { $k = Get-WmiObject -Namespace $ns -Class WEKF_PredefinedKey | Where-Object { $_.Id -eq $id }; "
        + "if (-not $k) { throw ('not found: ' + $id) }; $k.Enabled = $false; $null = $k.Put(); "
        + "$v = Get-WmiObject -Namespace $ns -Class WEKF_PredefinedKey | Where-Object { $_.Id -eq $id }; if ($v.Enabled) { throw ('not disabled: ' + $id) } }";

    [SupportedOSPlatform("windows")]
    public static KeyboardFilter Windows()
    {
        // Mutlaq yo'l, PATH qidirilmaydi.
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        return new KeyboardFilter(() => Scm.State(Service),
            (script, token) => FixedProcess.RunAsync(powershell, FixedProcess.PowerShellArgs(script), TimeSpan.FromSeconds(30), token));
    }

    // Avval PowerShell'siz xizmat: Pro/Home'da yo'q (`edition`). Funksiya yoqilgan, lekin xizmat ishlamasa "bloklandi" deyilmaydi.
    public async Task<(bool Available, string Reason)> AvailableAsync(CancellationToken token)
    {
        (bool Installed, bool Running) state;
        try { state = service(); }
        catch (Exception e) { return (false, $"{Service} xizmati tekshirilmadi: {e.Message}"); }
        if (!state.Installed) return (false, CadGuard.Edition);
        string feature;
        try { feature = (await run(ScriptFeatureState, token)).Trim(); }
        catch (Exception e) { return (false, $"Client-KeyboardFilter holati o'qilmadi: {e.Message}"); }
        if (feature == "Disabled") return (false, CadGuard.Edition);
        if (feature != "Enabled")
            // Sababga faqat bitta so'zli holat (masalan EnablePending) qo'shiladi.
            return (false, StateToken().IsMatch(feature) ? $"Client-KeyboardFilter holati: {feature}" : "Client-KeyboardFilter holati tushunarsiz");
        return state.Running ? (true, "") : (false, $"{Service} xizmati ishlamayapti");
    }

    public Task BlockAsync(CancellationToken token) => run(ScriptBlock, token);

    public Task UnblockAsync(CancellationToken token) => run(ScriptUnblock, token);

    [GeneratedRegex(@"\A[A-Za-z]{1,32}\z")]
    private static partial Regex StateToken();
}

// Mutlaq yo'ldagi qat'iy dasturni oynasiz, muddat bilan va kill-on-close Job ichida bajaradi. Stdout qaytadi.
internal static class FixedProcess
{
    private const int MaxError = 512;

    internal static string[] PowerShellArgs(string script) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script];

    [SupportedOSPlatform("windows")]
    public static async Task<string> RunAsync(string program, IReadOnlyList<string> arguments, TimeSpan timeout, CancellationToken token,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        if (!Path.IsPathFullyQualified(program)) throw new ArgumentException($"dastur mutlaq yo'l bo'lishi kerak: {program}");
        var name = Path.GetFileName(program);
        var start = new ProcessStartInfo(program)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(program)!,
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        foreach (var (key, value) in environment ?? new Dictionary<string, string>()) start.Environment[key] = value;
        // Bekor qilingan chaqiruv (xizmat to'xtayapti) skriptni boshlamaydi: boshlangan skript yarmida o'ldirilardi.
        token.ThrowIfCancellationRequested();
        using var job = SessionLauncher.NewJob();
        using var process = Process.Start(start) ?? throw new IOException($"{name} ishga tushmadi");
        // shortcut: bola Job'ga ishga tushgandan keyin qo'shiladi (shu lahzada ochgan nevarasi tashqarida qoladi); PowerShell bola
        // ochadigan skript paydo bo'lsa, CREATE_SUSPENDED bilan yaratilsin.
        if (!SessionLauncher.Assign(job, process.SafeHandle) && !process.HasExited)
        {
            var error = Marshal.GetLastPInvokeError();
            process.Kill();
            throw new Win32Exception(error, $"{name} Job'ga qo'shilmadi");
        }
        var output = process.StandardOutput.ReadToEndAsync(CancellationToken.None);
        var errors = process.StandardError.ReadToEndAsync(CancellationToken.None);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(timeout);
        try { await process.WaitForExitAsync(limit.Token); }
        catch (OperationCanceledException) when (!token.IsCancellationRequested) { throw new TimeoutException($"{name}: {timeout.TotalSeconds:0} s ichida tugamadi"); }
        // Job yopilganda daraxt o'ladi: muddat o'tganda ham, quvurni ushlab qolgan nevara bo'lsa ham.
        finally { job.Dispose(); }
        var text = await output.WaitAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
        var failure = (await errors.WaitAsync(TimeSpan.FromSeconds(5), CancellationToken.None)).Trim();
        if (process.ExitCode != 0)
            throw new IOException($"{name}: chiqish kodi {process.ExitCode}: {(failure.Length > MaxError ? failure[..MaxError] + "..." : failure)}");
        return text;
    }
}
