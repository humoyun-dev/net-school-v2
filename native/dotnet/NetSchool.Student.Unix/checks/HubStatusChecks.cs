using System.Diagnostics;
using System.Runtime.Versioning;
using NetSchool.Student.Unix;

internal static class HubStatusChecks
{
    internal static readonly (string Wire, HubStatus Status)[] States =
    [
        ("online", new("yuklangan", "so‘nggi hisobot qabul qilindi")),
        ("report_failed", new("yuklangan", "so‘nggi hisobot muvaffaqiyatsiz")),
        ("config_unavailable", new("topilmadi yoki o‘qib bo‘lmadi", "noma’lum")),
        ("unknown", new("noma’lum", "noma’lum"))
    ];

    [UnsupportedOSPlatform("windows")]
    internal static void WriteHelper(string path, string body)
    {
        File.WriteAllText(path, "#!/bin/sh\n" + body + "\n");
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    internal static async Task RunAsync()
    {
        if (OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var dir = Directory.CreateTempSubdirectory();
        var path = Path.Combine(dir.FullName, "helper");
        var output = Path.Combine(dir.FullName, "reply");
        try
        {
            async Task Check(string name, HubStatus expected)
            {
                var actual = await InstalledHelper.ReadHubStatusAsync(path).WaitAsync(TimeSpan.FromSeconds(6));
                if (actual != expected) throw new InvalidOperationException($"Hub holati: {name}");
            }
            await Check("helper topilmadi", HubStatus.Unknown);
            WriteHelper(path, """
                [ "$#" = 1 ] && [ "$1" = hub-status ] || exit 12
                /bin/cat "${0%/*}/reply"
                """);
            foreach (var (wire, state) in States)
            {
                await File.WriteAllTextAsync(output, wire + "\n");
                await Check(wire, state);
            }
            foreach (var bad in new[] { "", "online", " online\n", "ONLINE\n", "online\r\n", "\uFEFFonline\n", "online\nunknown\n",
                "online\n\0", "0.1.0\n", new string('x', 70_000) })
            {
                await File.WriteAllTextAsync(output, bad);
                await Check("yaroqsiz chiqish", HubStatus.Unknown);
            }
            WriteHelper(path, "printf 'online\\n'; exit 1");
            await Check("eski helper yoki nol bo‘lmagan kod", HubStatus.Unknown);
            WriteHelper(path, "printf 'online\\n'; printf 'x' >&2");
            await Check("stderr", HubStatus.Unknown);
            WriteHelper(path, "exec /bin/sleep 30");
            await Check("vaqt chegarasi", HubStatus.Unknown);

            var marker = Path.Combine(dir.FullName, "pid");
            WriteHelper(path, """
                dir=${0%/*}
                echo $$ > "$dir/pid.tmp" && /bin/mv "$dir/pid.tmp" "$dir/pid"
                exec /bin/sleep 30
                """);
            using var stop = new CancellationTokenSource();
            var pending = InstalledHelper.ReadHubStatusAsync(path, stop.Token);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            while (!File.Exists(marker)) await Task.Delay(10, deadline.Token);
            var pid = int.Parse(await File.ReadAllTextAsync(marker, deadline.Token));
            using var child = Process.GetProcessById(pid);
            stop.Cancel();
            try { await pending.WaitAsync(TimeSpan.FromSeconds(1)); throw new Exception("Bekor qilish o‘tmadi."); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(1));
        }
        finally { dir.Delete(true); }
        Console.WriteLine("Hub holatining to‘rt javobi, eski/yaroqsiz helper, stdout/stderr, muddat va bekor qilish tekshirildi.");
    }
}
