using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Text.RegularExpressions;
using NetSchool.Device.Helper;
using NetSchool.Service;

// Task 13 (D08): process guard skaneri (`ProcScanner`), Keyboard Filter (`KeyboardFilter`) va qat'iy dastur chaqiruvi.
// Haqiqiy WEKF, PowerShell, SYSTEM tokeni va explorer'ni ochish fizik Windows'da.
internal static partial class LockdownChecks
{
    private const uint Student = 1;

    public static async Task RunAsync()
    {
        Scanner();
        await Filter();
        await CancelledRunner();
        // Go manbasi faqat repo ko'rinadigan joyda (Wine'ga faqat publish katalogi ulanadi).
        if (OperatingSystem.IsWindows()) return;
        Scripts();
        AppLockerScripts();
    }

    // Bekor qilingan chaqiruv dasturni umuman ishga tushirmaydi (xizmat to'xtayotganda yangi skript boshlanmaydi).
    private static async Task CancelledRunner()
    {
        using var stopped = new CancellationTokenSource();
        stopped.Cancel();
        var missing = Path.Combine(Path.GetTempPath(), "netschool-yoq", "dastur.exe");
#pragma warning disable CA1416 // token tekshiruvi har platformada birinchi bo'lib ishlaydi
        await Check.ThrowsAsync<OperationCanceledException>(() => FixedProcess.RunAsync(missing, [], TimeSpan.FromSeconds(1), stopped.Token),
            "bekor qilingan chaqiruv dastur ishga tushirmaydi");
#pragma warning restore CA1416
    }

    private static ProcInfo P(uint pid, uint parent, string image, long created, uint session = Student) =>
        new(pid, parent, session, ProcDecision.Normalize(image), created);

    private static ProcAllow Allow() => ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", "", 400);

    private const string Note = @"C:\Windows\System32\notepad.exe";

    private static void Scanner()
    {
        var table = new FakeProcessTable();
        var armed = true;
        using var scans = new SemaphoreSlim(0);
        table.Scanned = () => scans.Release();
        // Kamida ikkita to'liq scan kutiladi: birinchisi o'zgarishdan oldin boshlangan bo'lishi mumkin.
        void Scans()
        {
            while (scans.Wait(0)) { }
            for (var i = 0; i < 3; i++) Check.True(scans.Wait(5_000), "scan davom etyapti");
        }
        var scanner = new ProcScanner(table, Allow(), self: 400, TimeSpan.FromMilliseconds(5));
        Check.True(scanner.State == "off" && scanner.LastError == null, "boshida off");
        Check.True(scanner.Start(Student, () => Volatile.Read(ref armed)) && scanner.State == "active", "baseline olinib guard yoqiladi");
        Scans();
        Check.True(table.Killed.IsEmpty, "baseline jarayonlari o'ldirilmaydi");
        table.Add(P(900, 700, Note, 50));
        table.Add(P(901, 700, Note, 50, session: 0));
        Scans();
        Check.Eq(string.Join(',', table.Killed), "900", "faqat o'quvchi sessiyasidagi yangi jarayon o'ldiriladi");

        Volatile.Write(ref armed, false);
        // Qurolsiz paytda snapshot olinmaydi: davom etayotgan scan tugashini kutamiz.
        Thread.Sleep(30);
        table.Add(P(902, 700, Note, 60));
        Thread.Sleep(60);
        Check.True(!table.Killed.Contains(902u), "qurolsiz (lease tugagan yoki sikl osilgan): hech narsa o'ldirilmaydi");
        Volatile.Write(ref armed, true);
        Scans();
        Check.True(table.Killed.Contains(902u), "qayta qurollansa o'ldiriladi");

        // Yakunlanmagan kill: Go kabi holat `active`, xato saqlanadi.
        table.KillFails = true;
        table.Add(P(903, 700, Note, 70));
        Scans();
        Check.True(scanner.State == "active" && scanner.LastError != null, "to'xtatib bo'lmagan jarayon: xato yoziladi");
        table.KillFails = false;
        Scans();
        table.Fail = true;
        Until(() => scanner.State == "failed", "snapshot yiqilsa `failed`");
        table.Fail = false;
        Until(() => scanner.State == "active", "snapshot tiklansa `active`");

        scanner.Stop();
        var killed = table.Killed.Count;
        table.Add(P(904, 700, Note, 80));
        Thread.Sleep(60);
        Check.True(scanner.State == "off" && table.Killed.Count == killed, "Stop'dan keyin hech narsa o'ldirilmaydi");
        scanner.Stop();

        // Yangi baseline: avvalgi bloklashdan keyin ochilgan dasturlar endi baseline.
        Check.True(scanner.Start(Student, () => true), "qayta yoqiladi");
        Thread.Sleep(60);
        Check.True(table.Killed.Count == killed, "yangi baseline ichidagi 904 o'ldirilmaydi");
        scanner.Stop();

        table.Fail = true;
        Check.True(!scanner.Start(Student, () => true) && scanner.State == "failed" && scanner.LastError != null, "baseline olinmasa guard yoqilmaydi");
        table.Fail = false;
        Check.True(!scanner.Start(7, () => true) && scanner.State == "failed", "bo'sh baseline: guard yoqilmaydi");
        table.Add(P(10, 4, Note, 1, session: 0));
        Check.True(!scanner.Start(0, () => true) && scanner.State == "failed", "session 0 hech qachon qo'riqlanmaydi");
        var blind = new ProcScanner(table, ProcDecision.DefaultAllow("", "", ""), 400, TimeSpan.FromMilliseconds(5));
        Check.True(!blind.Start(Student, () => true) && blind.State == "failed", "Windows kataloglari noma'lum: guard yoqilmaydi");
        Check.True(table.Opened == table.Closed && table.Opened > 10, $"hamma snapshot yopilgan ({table.Opened})");
    }

    private static void Until(Func<bool> done, string what)
    {
        for (var i = 0; i < 500 && !done(); i++) Thread.Sleep(10);
        Check.True(done(), what);
    }

    private static async Task Filter()
    {
        var ran = new List<string>();
        var output = "";
        Exception? serviceError = null, runError = null;
        var service = (Installed: true, Running: true);
        var filter = new KeyboardFilter(() => serviceError != null ? throw serviceError : service, (script, _) =>
        {
            ran.Add(script);
            return runError != null ? Task.FromException<string>(runError) : Task.FromResult(output);
        });
        async Task<(bool Available, string Reason)> Ask(string text, bool installed = true, bool running = true)
        {
            (output, service) = (text, (installed, running));
            ran.Clear();
            return await filter.AvailableAsync(default);
        }

        // Go `TestAvailableFeatureStates`.
        Check.True(await Ask("Enabled\r\n") is (true, "") && ran is [KeyboardFilter.ScriptFeatureState], "yoqilgan va ishlayapti: mavjud");
        Check.True(await Ask("Disabled\r\n") is (false, "edition"), "funksiya o'chiq: edition");
        foreach (var (text, running, name) in new[]
        {
            ("EnablePending\r\n", true, "reboot kutilmoqda"), ("Enabled", false, "xizmat to'xtagan"), ("x; rm -rf /\r\n", true, "axlat"), ("", true, "bo'sh"),
        })
        {
            var (available, reason) = await Ask(text, running: running);
            Check.True(!available && reason.Length > 0 && reason != "edition" && !reason.Contains("rm -rf"), $"edition emas, sababi bor: {name} ({reason})");
        }
        Check.True(await Ask("Enabled", installed: false) is (false, "edition") && ran.Count == 0, "xizmat yo'q (Pro/Home): edition, PowerShell ishga tushmaydi");
        serviceError = new IOException("SCM yopiq");
        var probe = await Ask("Enabled");
        Check.True(!probe.Available && probe.Reason.Contains("SCM yopiq") && ran.Count == 0, "xizmat tekshiruvi xatosi: edition emas");
        serviceError = null;
        runError = new IOException("powershell.exe: exit 1");
        probe = await Ask("");
        Check.True(!probe.Available && probe.Reason.Contains("exit 1"), "PowerShell xatosi: edition emas");

        runError = null;
        ran.Clear();
        await filter.BlockAsync(default);
        await filter.UnblockAsync(default);
        Check.True(ran is [KeyboardFilter.ScriptBlock, KeyboardFilter.ScriptUnblock], "Block va Unblock faqat o'z qat'iy skriptini bajaradi");
        runError = new IOException("rad");
        await Check.ThrowsAsync<IOException>(() => filter.BlockAsync(default), "Block xatosi yuqoriga chiqadi");
        await Check.ThrowsAsync<IOException>(() => filter.UnblockAsync(default), "Unblock xatosi yuqoriga chiqadi");
    }

    // Skriptlar Go manbasidagi bilan bayt-bayt bir xil va hech narsa qo'shilmaydigan konstantalar.
    private static void Scripts()
    {
        var go = File.ReadAllText(Check.RepoFile("native/helper/internal/cad/kbfilter_windows.go"));
        string Go(string name) =>
            string.Concat(Literal().Matches(Regex.Match(go, $@"\t{name} = ((?:`[^`]*`(?:\s*\+\s*)?)+)").Groups[1].Value).Select(m => m.Groups[1].Value));
        foreach (var (name, script) in new[]
        {
            ("scriptFeatureState", KeyboardFilter.ScriptFeatureState), ("scriptBlock", KeyboardFilter.ScriptBlock), ("scriptUnblock", KeyboardFilter.ScriptUnblock),
        })
        {
            Check.Eq(script, Go(name), $"Go skripti bilan bir xil: {name}");
            Check.True(!script.Contains('"') && !script.Contains('\n'), $"bir qator va qo'shtirnoqsiz: {name}");
        }
        Check.Eq(string.Join('|', FixedProcess.PowerShellArgs("SKRIPT")), "-NoProfile|-NonInteractive|-ExecutionPolicy|Bypass|-Command|SKRIPT",
            "powershell.exe argumentlari qat'iy");
    }

    // AppLocker skriptlari ham Go bilan bayt-bayt bir xil; hubdan kelgan matn skriptga qo'shilmaydi.
#pragma warning disable CA1416 // faqat matn konstantalari
    private static void AppLockerScripts()
    {
        var go = File.ReadAllText(Check.RepoFile("native/helper/internal/applocker/system_windows.go")).ReplaceLineEndings("\n");
        string Go(string name) => Regex.Match(go, $@"\t{name} = `([^`]*)`").Groups[1].Value;
        foreach (var (name, script) in new[]
        {
            ("psInstances", AppLockerBridge.ScriptInstances), ("psWrite", AppLockerBridge.ScriptWrite), ("psRemove", AppLockerBridge.ScriptRemove),
            ("psPackages", AppLockerBridge.ScriptPackages),
        })
            Check.Eq(script, Go(name), $"Go skripti bilan bir xil: {name}");
        Check.Eq(AppLockerBridge.Prelude, "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n" +
            "trap { Write-Error -ErrorRecord $_ -ErrorAction Continue; exit 1 }\n$ns = 'root\\cimv2\\mdm\\dmmap'\n" +
            "$parent = './Vendor/MSFT/AppLocker/ApplicationLaunchRestrictions/NetSchool'\n" +
            "$classes = 'MDM_AppLocker_ApplicationLaunchRestrictions01_EXE03', 'MDM_AppLocker_MSI03', 'MDM_AppLocker_Script03', " +
            "'MDM_AppLocker_ApplicationLaunchRestrictions01_StoreApps03'\n", "skript boshi Go psPrelude bilan bir xil");
        // PowerShell 5.1: Get-Content satri JSON'da obyekt bo'lib chiqadi (7.x da emas), shuning uchun u avval oddiy satrga aylantiriladi.
        Check.True(InstalledApps.Script.Contains("n = 'Path'; e = { \"$path\" }"), "dasturlar skripti yo'lni oddiy satr qilib yozadi");
    }
#pragma warning restore CA1416

    [GeneratedRegex("`([^`]*)`")]
    private static partial Regex Literal();

    // Wine/Windows: haqiqiy Toolhelp snapshot, TerminateProcess va kill-on-close Job.
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        OsAdapters();
        await RealRunner();
        RealScanner();
    }

    // Oboi porti (SystemParametersInfoW) va AppLocker ko'prigining P/Invoke qismi haqiqatan chaqiriladi; hech qaysi qoida
    // yozilmaydi, oboi sinovdan keyin qaytariladi.
    [SupportedOSPlatform("windows")]
    private static void OsAdapters()
    {
        var dir = Directory.CreateTempSubdirectory("ns-os").FullName;
        var port = new WallpaperPort(Path.Combine(dir, "lock"));
        var before = port.Get();
        try
        {
            var image = Path.Combine(dir, "a.bmp");
            // 1x1 24-bit BMP.
            File.WriteAllBytes(image, Convert.FromHexString(
                "424D3A000000000000003600000028000000010000000100000001001800000000000400000000000000000000000000000000000000FF00"));
            port.Set(image);
            Check.Eq(port.Get(), image, "SPI_SETDESKWALLPAPER / SPI_GETDESKWALLPAPER");
            var kept = port.Keep(image);
            Check.True(kept.EndsWith("locked-wallpaper.bmp") && File.ReadAllBytes(kept).SequenceEqual(File.ReadAllBytes(image)), "qulflangan oboi nusxasi");
            port.RefreshPolicy();
        }
        finally { port.Set(before); }
        Check.Eq(port.Get(), before, "asl oboi qaytarildi");

        var bridge = new AppLockerBridge(dir, default);
        _ = bridge.DomainJoined();
        _ = bridge.SrpV2Rules();
        _ = bridge.PolicyFiles();
        Check.True(bridge.Build() > 0, "NetGetJoinInformation, SrpV2 va MDM papkasi xatosiz o'qiladi");
        try
        {
            using var self = Process.GetCurrentProcess();
            var user = StandardUserCheck.Read((uint)self.SessionId);
            Check.True(user.Sid.StartsWith("S-1-"), $"konsol foydalanuvchisi tokeni o'qildi (admin={user.Admin})");
        }
        catch (System.ComponentModel.Win32Exception e) { Console.WriteLine($"-- WTS tokeni bu muhitda yo'q (LocalSystem kerak): {e.NativeErrorCode}"); }
        Directory.Delete(dir, recursive: true);
    }

    [SupportedOSPlatform("windows")]
    private static async Task RealRunner()
    {
        var cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        var output = await FixedProcess.RunAsync(cmd, ["/c", "echo", "salom"], TimeSpan.FromSeconds(30), default);
        Check.Eq(output.Trim(), "salom", "qat'iy dastur chiqishi o'qiladi");
        var failed = await Check.ThrowsAsync<IOException>(() => FixedProcess.RunAsync(cmd, ["/c", "exit", "3"], TimeSpan.FromSeconds(30), default),
            "nol bo'lmagan chiqish kodi xato");
        Check.True(failed.Message.Contains("cmd.exe") && failed.Message.Contains('3'), $"xatoda dastur va kod bor: {failed.Message}");

        var self = Environment.ProcessPath!;
        int[] Sleepers() => [.. Process.GetProcessesByName(Path.GetFileNameWithoutExtension(self)).Select(p => p.Id).Where(id => id != Environment.ProcessId)];
        Check.Eq(Sleepers().Length, 0, "tayyorgarlik: boshqa nusxa yo'q");
        var watch = Stopwatch.StartNew();
        await Check.ThrowsAsync<TimeoutException>(() => FixedProcess.RunAsync(self, ["--child-sleep"], TimeSpan.FromSeconds(3), default), "muddati o'tgan chaqiruv uziladi");
        Check.True(watch.Elapsed < TimeSpan.FromSeconds(30), $"tez uziladi ({watch.Elapsed.TotalSeconds:F1} s)");
        Until(() => Sleepers().Length == 0, "uzilgan bola jarayon o'ldirilgan");
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        await Check.ThrowsAsync<OperationCanceledException>(() => FixedProcess.RunAsync(self, ["--child-sleep"], TimeSpan.FromMinutes(1), stop.Token),
            "xizmat to'xtashi chaqiruvni uzadi");
        Until(() => Sleepers().Length == 0, "to'xtatilganda bola jarayon o'ldirilgan");
    }

    [SupportedOSPlatform("windows")]
    private static void RealScanner()
    {
        var table = new ToolhelpProcesses();
        var session = (uint)Process.GetCurrentProcess().SessionId;
        var me = (uint)Environment.ProcessId;
        using (var snapshot = table.Take(session, kill: false))
        {
            var own = snapshot.Processes[me];
            Check.True(own.Session == session && own.Image == ProcDecision.Normalize(Environment.ProcessPath!) && own.Created > 0 && !own.Stale,
                $"snapshot o'z jarayonimizni to'liq o'qiydi: s{own.Session} {own.Image}");
            Check.True(snapshot.Processes.Count > 1 && !snapshot.Kill(me), "kill: false snapshot hech kimni o'ldira olmaydi");
        }
        var created = Process.GetCurrentProcess().StartTime.ToFileTimeUtc();
        using (var snapshot = table.Take(session, kill: true))
        {
            Check.True(Math.Abs(snapshot.Processes[me].Created - created) < TimeSpan.TicksPerSecond, "Created FILETIME");
            Check.True(!snapshot.Kill(0xFFFF_FFF0), "noma'lum PID o'ldirilmaydi");
        }

        var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var allow = ProcDecision.DefaultAllow(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), windows, "", me);
        var scanner = new ProcScanner(table, allow, me, TimeSpan.FromMilliseconds(250));
        Check.True(scanner.Start(session, () => true), $"haqiqiy baseline: {scanner.LastError?.Message}");
        try
        {
            var cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            using var stranger = Process.Start(new ProcessStartInfo(cmd, ["/c", "pause"]) { UseShellExecute = false, RedirectStandardInput = true })!;
            using var same = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, ["--child-sleep"]) { UseShellExecute = false })!;
            try
            {
                var died = stranger.WaitForExit(10_000);
                Check.True(died, $"baseline'dan keyin ochilgan begona dastur o'ldiriladi ({scanner.State}: {scanner.LastError?.Message})");
                Check.True(!same.WaitForExit(1_500), "baseline dasturining o'z bolasi (bir xil exe) yashaydi");
            }
            finally
            {
                if (!same.HasExited) same.Kill();
                if (!stranger.HasExited) stranger.Kill();
            }
        }
        finally { scanner.Stop(); }
        using var after = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"), ["/c", "pause"])
            { UseShellExecute = false, RedirectStandardInput = true })!;
        Check.True(!after.WaitForExit(1_500), "Stop'dan keyin yangi dastur yashaydi");
        after.Kill();
    }
}

internal sealed class FakeProcessTable : IProcessTable
{
    private const uint Student = 1;

    private readonly ConcurrentDictionary<uint, ProcInfo> _procs = new(new Dictionary<uint, ProcInfo>
    {
        [400] = new(400, 4, 0, @"c:\program files\netschool student\service\netschool.service.exe", 1),
        [700] = new(700, 1, Student, @"c:\windows\explorer.exe", 2),
        [800] = new(800, 1, 2, @"c:\windows\explorer.exe", 3),
    });

    public readonly ConcurrentQueue<uint> Killed = new();
    public volatile bool Fail, KillFails;
    public volatile int Opened, Closed;
    public Action? Scanned;

    public void Add(ProcInfo p) => _procs[p.Pid] = p;

    public IProcessSnapshot Take(uint session, bool kill)
    {
        if (Fail)
        {
            Scanned?.Invoke();
            throw new IOException("snapshot olinmadi");
        }
        Interlocked.Increment(ref Opened);
        return new Snapshot(this, new(_procs), kill);
    }

    private sealed class Snapshot(FakeProcessTable table, Dictionary<uint, ProcInfo> procs, bool kill) : IProcessSnapshot
    {
        public Dictionary<uint, ProcInfo> Processes => procs;

        public bool Kill(uint pid)
        {
            if (!kill || table.KillFails) return false;
            table.Killed.Enqueue(pid);
            table._procs.TryRemove(pid, out _);
            return true;
        }

        public void Dispose()
        {
            Interlocked.Increment(ref table.Closed);
            table.Scanned?.Invoke();
        }
    }
}
