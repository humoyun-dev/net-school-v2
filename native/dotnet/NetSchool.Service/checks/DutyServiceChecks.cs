using System.Runtime.InteropServices;
using System.Security.Cryptography;
using NetSchool.Device.Helper;
using NetSchool.Service;

// Task 16: msiexec shakllari va jarayoni, Event Log chegarasi (Go `loglimit_test.go`), Windows adapterlari (Wine).
internal static class DutyServiceChecks
{
    private static string Temp() => Directory.CreateTempSubdirectory("ns-duty-").FullName;

    public static async Task RunPortableAsync()
    {
        LogLimit();
        Commands();
        await Processes();
        if (nint.Size == 8) Layout();
    }

#pragma warning disable CA1416 // Faqat tuzilma siljishlari: hech qanday Windows chaqiruvi yo'q.
    // USER_INFO_2 (lmaccess.h, 64-bit): noto'g'ri tuzilma boshqa maydonni muddat deb o'qirdi.
    private static void Layout() =>
        Check.True(Marshal.OffsetOf<LocalAccounts.UserInfo2>("Flags") == 40 && Marshal.OffsetOf<LocalAccounts.UserInfo2>("AcctExpires") == 104,
            "USER_INFO_2 siljishlari");
#pragma warning restore CA1416

    private static void LogLimit()
    {
        var now = 0L;
        var limiter = new LogLimiter(() => now);
        Check.True(limiter.Allow("a"), "birinchi xabar o'tadi");
        now += 540_000;
        Check.True(!limiter.Allow("a") && limiter.Allow("b"), "bir xil xabar oyna ichida o'tmaydi, boshqasi o'tadi");
        now += 61_000;
        Check.True(limiter.Allow("a") && !limiter.Allow("b"), "oyna o'tgach yana o'tadi");
        for (var i = 0; i < 10 * LogLimiter.Max; i++) limiter.Allow($"xabar {i}");
        Check.True(limiter.Count <= LogLimiter.Max, "xotira chegaralangan");

        var written = new List<string>();
        var warn = new LogLimiter(() => now).Wrap(written.Add);
        warn("xato: 1");
        warn("xato: 1");
        warn("xato: 2");
        now += 660_000;
        warn("xato: 1");
        Check.Eq(string.Join('|', written), "xato: 1|xato: 2|xato: 1", "o'ralgan jurnal");
    }

    private static void Commands()
    {
        var packages = Path.Combine(Temp(), "packages");
        var sha = new string('a', 64);
        var package = Path.Combine(packages, sha + ".msi");
        foreach (var (uninstall, verb) in new[] { (false, "/i"), (true, "/x") })
        {
            var (program, arguments) = MsiInstaller.Command(packages, packages, uninstall, package);
            Check.True(program == Path.Combine(packages, "msiexec.exe") && arguments.SequenceEqual([verb, package, "/qn", "/norestart"]),
                $"msiexec {verb} <paket> /qn /norestart, boshqa argument yo'q");
        }
        foreach (var bad in new[]
        {
            sha + ".msi", Path.Combine(packages, "..", sha + ".msi"), Path.Combine(packages, "sub", sha + ".msi"), Path.Combine(Temp(), sha + ".msi"),
            Path.Combine(packages, "evil.msi"), Path.Combine(packages, sha + ".exe"), Path.Combine(packages, sha.ToUpperInvariant() + ".msi"),
            package + " /passive", package + "\" TRANSFORMS=x", "http://hub/" + sha + ".msi",
        })
            Check.Throws<ArgumentException>(() => MsiInstaller.Command(packages, packages, false, bad), $"boshqa yo'l yoki argument rad etiladi: {Path.GetFileName(bad)}");
    }

    private static async Task Processes()
    {
        var windows = OperatingSystem.IsWindows();
        var shell = windows ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe") : "/bin/sh";
        string[] Script(string unix, string cmd) => windows ? ["/c", cmd] : ["-c", unix];

        Check.Eq(await MsiInstaller.ExitCodeAsync(shell, Script("exit 7", "exit 7"), default), 7, "chiqish kodi qaytadi");
        var marker = Path.Combine(Temp(), "marker");
        using var already = new CancellationTokenSource();
        already.Cancel();
        await Check.ThrowsAsync<OperationCanceledException>(() => MsiInstaller.ExitCodeAsync(shell, Script($"touch '{marker}'", $"echo x > {marker}"), already.Token),
            "bekor qilingan chaqiruv dastur boshlamaydi");
        Check.True(!File.Exists(marker), "dastur ishga tushmadi");

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(1));
        var watch = System.Diagnostics.Stopwatch.StartNew();
        await Check.ThrowsAsync<OperationCanceledException>(() => MsiInstaller.ExitCodeAsync(shell,
            Script($"echo $$ > '{marker}'; exec sleep 30", "ping -n 30 127.0.0.1 >nul"), stop.Token), "bekor qilingan jarayon kodi natija emas");
        Check.True(watch.Elapsed < TimeSpan.FromSeconds(20), "jarayon kutilmaydi");
        if (windows) return;
        var proc = $"/proc/{File.ReadAllText(marker).Trim()}";
        for (var i = 0; i < 100 && Directory.Exists(proc) && !File.ReadAllText(proc + "/status").Contains("State:\tZ"); i++) await Task.Delay(20);
        Check.True(!Directory.Exists(proc) || File.ReadAllText(proc + "/status").Contains("State:\tZ"), "bekor qilingan jarayon o'ldirilgan");
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        await LockedPackage();
        var dir = Temp();
        var package = Path.Combine(dir, new string('b', 64) + ".msi");
        var installer = new MsiInstaller(dir);
        File.WriteAllText(package, "msi emas");
        using (var file = new FileStream(package, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var error = Check.Throws<InvalidDataException>(() => installer.Signer(file, package), "imzosiz fayl WinVerifyTrust'dan o'tmaydi");
            Console.WriteLine($"   {error.Message}");
        }
        File.Delete(package);
        var exit = await installer.RunAsync(false, package, default);
        Check.True(exit != 0, $"haqiqiy msiexec: yo'q paket muvaffaqiyat emas (kod {exit})");

        var accounts = new LocalAccounts();
        try
        {
            var admins = accounts.Admins();
            Check.True(admins.All(a => a.Sid.StartsWith("S-1-", StringComparison.Ordinal)), $"Administrators a'zolari: {string.Join(", ", admins.Select(a => $"{a.Name}/{a.Kind}/{a.Enabled}"))}");
        }
        catch (Exception e) { Check.True(e is System.ComponentModel.Win32Exception or IOException, $"adminlar o'qilmadi, istisno bilan: {e.Message}"); }
        Check.True(accounts.Lookup("netschool-yoq-hisob") == null, "yo'q hisob: null");
        var host = accounts.Host();
        Check.True(host.Build > 0, $"kompyuter: domen={host.DomainJoined} nashr='{host.Edition}' build={host.Build}");

        using (KeepAwake.Hold("NetSchool sinovi")) Check.True(true, "PowerSetRequest qabul qilindi");

        await Check.ThrowsAsync<InvalidOperationException>(() => new MeshWatch("NetSchoolYoqXizmat").CheckAsync(), "o'rnatilmagan MeshAgent: istisno");
        await Check.ThrowsAsync<InvalidOperationException>(() => new MeshWatch("NetSchoolYoqXizmat").RestartAsync(), "o'rnatilmagan xizmatni to'xtatib bo'lmaydi");
        // Yangi Wine prefiksida ishlayotgan xizmat bo'lmasligi mumkin.
        var running = System.ServiceProcess.ServiceController.GetServices().FirstOrDefault(s => s.Status == System.ServiceProcess.ServiceControllerStatus.Running)?.ServiceName;
        if (running == null) Console.WriteLine("SKIP ishlayotgan xizmat yo'q: MeshWatch `running` holati tekshirilmadi");
        else Check.Eq(await new MeshWatch(running).CheckAsync(), "running", $"ishlayotgan xizmat ({running}): running");
    }

    // Tekshirilgan paket msiexec tugaguncha yozilmaydi, o'chirilmaydi va nomi almashtirilmaydi.
    private static async Task LockedPackage()
    {
        var dir = Temp();
        var content = "msi baytlari"u8.ToArray();
        var sha = Convert.ToHexStringLower(SHA256.HashData(content));
        var installer = new Tamper();
        var action = new SoftwareAction("0b6c1f3e-5a2d-4c8b-9e1f-2a3b4c5d6e7f", "install", "msi", sha, content.Length, [installer.Publisher]);
        var result = await SoftwareInstall.RunAsync(action, () => dir, new Packages(content), installer, default);
        Check.True(result!.Outcome == "done" && installer.Checked == 2, "tekshiruv va o'rnatish davomida fayl qulflangan");
    }

    private sealed class Tamper : IInstaller
    {
        public readonly string Publisher = new('c', 40);
        public int Checked;

        public string Signer(FileStream package, string path)
        {
            Locked(path);
            return Publisher;
        }

        public Task<int> RunAsync(bool uninstall, string path, CancellationToken ct)
        {
            Locked(path);
            // msiexec kabi o'qish ochiq qoladi.
            Check.True(File.ReadAllText(path) == "msi baytlari", "o'qish mumkin");
            return Task.FromResult(0);
        }

        private void Locked(string path)
        {
            Refused(() => new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete).Dispose(), "yozib bo'lmaydi");
            Refused(() => File.Delete(path), "o'chirib bo'lmaydi");
            Refused(() => File.Move(path, path + ".old"), "nomini almashtirib bo'lmaydi");
            Refused(() => File.Move(Other(path), path, overwrite: true), "ustidan boshqa fayl qo'yib bo'lmaydi");
            Checked++;
        }

        private static string Other(string path)
        {
            var other = path + ".other";
            File.WriteAllText(other, "boshqa");
            return other;
        }

        private static void Refused(Action change, string what)
        {
            try { change(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Console.WriteLine($"OK {what}");
                return;
            }
            throw new InvalidOperationException($"YIQILDI: {what}");
        }
    }

    private sealed class Packages(byte[] content) : ISoftwareHub
    {
        public Task<byte[]> SoftwareActionAsync() => throw new NotSupportedException();
        public Task SoftwareResultAsync(string id, byte[] body) => throw new NotSupportedException();
        public Task DownloadAsync(string sha256, string file, long size, CancellationToken ct) => File.WriteAllBytesAsync(file, content, ct);
    }
}
