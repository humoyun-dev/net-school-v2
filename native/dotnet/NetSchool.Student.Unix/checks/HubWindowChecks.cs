using System.Diagnostics;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using NetSchool.Student.Unix;

internal static class HubWindowChecks
{
    private static TextBlock[] Labels(StudentWindow window) => window.GetVisualDescendants().OfType<TextBlock>().ToArray();

    internal static bool Shows(StudentWindow window, HubStatus status)
    {
        var values = Labels(window).Select(label => label.Text).ToArray();
        return window.IsVisible && window.TryGetPlatformHandle() is { Handle: var h } && h != IntPtr.Zero &&
            values.Contains($"Hub sozlamasi — {status.Configuration}") && values.Contains($"Hubga ulanish — {status.Connection}");
    }

    internal static void RunInstalled(string wire)
    {
        var expected = HubStatusChecks.States.Single(s => s.Wire == wire).Status;
        var window = new StudentWindow(InstalledHelper.InstalledPath);
        window.Show();
        try
        {
            WaitUntil(() => Shows(window, expected), "o‘rnatilgan helper");
            Console.WriteLine($"{window.TryGetPlatformHandle()!.HandleDescriptor} · Hub sozlamasi — {expected.Configuration} · Hubga ulanish — {expected.Connection}");
        }
        finally { window.Close(); }
        WaitUntil(() => window.Updates.IsCompleted, "oynani yopish");
        window.Updates.GetAwaiter().GetResult();
    }

    internal static void RunTransitions()
    {
        if (OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var path = Path.Combine(dir.FullName, "helper");
            var reply = Path.Combine(dir.FullName, "reply");
            var marker = Path.Combine(dir.FullName, "pid");
            var calls = Path.Combine(dir.FullName, "calls");
            HubStatusChecks.WriteHelper(path, """
                dir=${0%/*}
                [ "$#" = 1 ] || exit 1
                case "$1" in
                  version) echo v1 ;;
                  hub-status)
                    echo hub >> "$dir/calls"
                    read -r state < "$dir/reply" || exit 1
                    if [ "$state" = stall ]; then
                      echo $$ > "$dir/pid.tmp" && /bin/mv "$dir/pid.tmp" "$dir/pid"
                      exec /bin/sleep 30
                    fi
                    echo "$state" ;;
                  *) exit 1 ;;
                esac
                """);

            File.WriteAllText(reply, "online\n");
            var window = new StudentWindow(path, TimeSpan.FromMilliseconds(100));
            window.Show();
            try
            {
                foreach (var (wire, expected) in HubStatusChecks.States)
                {
                    File.WriteAllText(reply, wire + "\n");
                    WaitUntil(() => Shows(window, expected), wire);
                    Console.WriteLine($"{window.TryGetPlatformHandle()!.HandleDescriptor} · Hub sozlamasi — {expected.Configuration} · Hubga ulanish — {expected.Connection}");
                }
                File.WriteAllText(reply, "online\n");
                WaitUntil(() => Shows(window, HubStatusChecks.States[0].Status), "qayta ulanish");
                File.WriteAllText(reply, "stall\n");
                WaitUntil(() => File.Exists(marker), "javobsiz helper");
                int inFlight = File.ReadAllLines(calls).Length;
                WaitUntil(() => Shows(window, HubStatus.Unknown), "eskirgan muvaffaqiyatni olib tashlash");
                if (File.ReadAllLines(calls).Length != inFlight) throw new Exception("So‘rovlar ustma-ust ishladi.");

                var firstPid = File.ReadAllText(marker);
                WaitUntil(() => File.ReadAllText(marker) != firstPid, "keyingi so‘rov");
                using var blocked = Process.GetProcessById(int.Parse(File.ReadAllText(marker)));
                var labels = Labels(window);
                var before = labels.Select(label => label.Text).ToArray();
                var beforeCalls = File.ReadAllText(calls);
                window.Close();
                WaitUntil(() => window.Updates.IsCompleted, "yopilgan oynaning so‘rovi", 1_000);
                window.Updates.GetAwaiter().GetResult();
                if (!blocked.WaitForExit(1_000) || beforeCalls != File.ReadAllText(calls) ||
                    !before.SequenceEqual(labels.Select(label => label.Text))) throw new Exception("Yopilgandan keyin holat o‘zgardi.");
            }
            finally { if (window.IsVisible) window.Close(); }
        }
        finally { dir.Delete(true); }
        Console.WriteLine("Ayni oynada yangilanish, eskirish, ustma-ust so‘rov yo‘qligi va yopish tekshirildi.");
    }

    private static void WaitUntil(Func<bool> check, string name, int timeoutMs = 6_000)
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs));
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(10) };
        bool ready = false;
        timer.Tick += (_, _) =>
        {
            if (check()) { ready = true; stop.Cancel(); }
        };
        timer.Start();
        try { Dispatcher.UIThread.MainLoop(stop.Token); }
        finally { timer.Stop(); }
        if (!ready) throw new InvalidOperationException($"Oyna tekshiruvi muddatdan oshdi: {name}.");
    }
}
