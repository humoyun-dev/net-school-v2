using System.Diagnostics;

namespace NetSchool.Student.Unix;

internal static class ServiceStatusChecks
{
    internal static async Task RunAsync()
    {
        const string active = "LoadState=loaded\nActiveState=active\n";
        const string absent = "LoadState=not-found\nActiveState=inactive\n";
        const string unknown = "noma’lum", unavailable = "xizmat boshqaruvchisi mavjud emas", denied = "o‘qishga ruxsat yo‘q";
        (int Code, string Output, string Error, string Expected)[] linux =
        [
            (0, active, "", "faol"),
            (0, "ActiveState=inactive\nLoadState=loaded\n", "", "faol emas"),
            (0, "LoadState=loaded\nActiveState=failed\n", "", "faol emas"),
            (0, absent, "", "topilmadi"),
            (4, absent, "", "topilmadi"),
            (1, absent, "", unknown),
            (1, active, "", unknown),
            (0, "LoadState=not-found\nActiveState=active\n", "", unknown),
            (0, "LoadState=loaded\nActiveState=activating\n", "", unknown),
            (0, "LoadState=masked\nActiveState=inactive\n", "", unknown),
            (0, "ActiveState=active\n", "", unknown),
            (0, active + "ActiveState=active\n", "", unknown),
            (0, active + "extra data", "", unknown),
            (0, active, "kutilmagan diagnostika", unknown),
            (1, "", "System has not been booted with systemd as init system (PID 1). Can't operate.\nFailed to connect to bus: Host is down", unavailable),
            (1, "", "Failed to connect to system scope bus via local transport: No such file or directory", unavailable),
            (1, active, "Failed to connect to bus: Permission denied", denied),
            (1, "", "Failed to get properties: Access denied", denied),
            (1, "", "Failed to connect to bus: Host is down\nFailed to get properties: Access denied", unknown),
            (1, "", "kutilmagan diagnostika: Permission denied", unknown),
            (1, "", "kutilmagan diagnostika", unknown)
        ];
        for (int i = 0; i < linux.Length; i++)
        {
            var c = linux[i];
            Equal($"systemd {i + 1}", c.Expected, ServiceStatus.ParseSystemd(c.Code, c.Output, c.Error));
        }

        const string job = "system/uz.netschool.helper = {\n";
        const string nested = "\tenvironment = {\n\t\tstate = running\n\t}\n";
        const string missing = "Bad request.\nCould not find service \"uz.netschool.helper\" in domain for system\n";
        const string running = job + "\tstate = running\n}\n";
        (int Code, string Output, string Error, string Expected)[] mac =
        [
            (0, running, "", "faol"),
            (0, job + nested + "\tstate = not running\n}\n", "", "faol emas"),
            (0, job + "\tstate = waiting\n" + nested + "}\n", "", "faol emas"),
            (0, job + "\tstate = exited\n}\n", "", "faol emas"),
            (0, job + nested + "}\n", "", unknown),
            (0, job + "\tlast state = running\n}\n", "", unknown),
            (0, job + "\tstate = running again\n}\n", "", unknown),
            (0, job + "\tpid = 123\n}\n", "", unknown),
            (0, job + "\tstate = spawn scheduled\n}\n", "", unknown),
            (0, job + "\tstate = not running\n\tstate = running\n}\n", "", unknown),
            (0, "system/other = {\n\tstate = running\n}\n", "", unknown),
            (0, job + "\tstate = running\n", "", unknown),
            (0, running + "intruder\n", "", unknown),
            (0, job + "\tpath = /\n\t\tstate = running\n}\n", "", unknown),
            (0, running, "kutilmagan diagnostika", unknown),
            (113, "", missing, "topilmadi"),
            (113, "", missing.Replace("uz.netschool.helper", "other"), unknown),
            (113, "", "Could not find domain for system", unknown),
            (113, "", missing + "kutilmagan diagnostika", unknown),
            (1, "", missing, unknown),
            (1, running, "Could not print service: 1: Operation not permitted", denied),
            (61, "", "Could not print domain: 61: Connection refused", unavailable),
            (1, running, "", unknown)
        ];
        for (int i = 0; i < mac.Length; i++)
        {
            var c = mac[i];
            Equal($"launchd {i + 1}", c.Expected, ServiceStatus.ParseLaunchd(c.Code, c.Output, c.Error));
        }

        // /bin/cat faqat shu sinov yozgan matnni qaytaradi.
        var temp = Directory.CreateTempSubdirectory();
        try
        {
            var file = Path.Combine(temp.FullName, "javob");
            await File.WriteAllTextAsync(file, running);
            await CheckProcessAsync("oddiy javob", "faol", "/bin/cat", file);
            await File.WriteAllTextAsync(file, running + new string('\n', 65536));
            await CheckProcessAsync("uzun stdout", unknown, "/bin/cat", file);

            // /dev/null katalog bo‘la olmaydi. Har bir argument stderr oqimiga xato beradi.
            var invalidPaths = Enumerable.Repeat("/dev/null/" + new string('x', 200), 400).ToArray();
            await CheckProcessAsync("uzun stderr", unknown, "/bin/cat", invalidPaths);
            await CheckProcessAsync("javob muddati", unknown, "/bin/sleep", "30");
        }
        finally { temp.Delete(true); }
        Console.WriteLine($"Xizmat holati tekshirildi: systemd {linux.Length}, launchd {mac.Length}, jarayon 4.");
    }

    private static async Task CheckProcessAsync(string name, string expected, string exe, params string[] args)
    {
        var start = new ProcessStartInfo(exe)
        {
            UseShellExecute = false, WorkingDirectory = "/",
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.Environment.Clear();
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var process = Process.Start(start)!;
        try
        {
            var result = await ServiceStatus.ReadReplyAsync(process, systemd: false).WaitAsync(TimeSpan.FromSeconds(6));
            Equal(name, expected, result);
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(1));
        }
        finally
        {
            if (!process.HasExited) process.Kill();
        }
    }

    private static void Equal(string name, string expected, string actual)
    {
        if (actual != expected) throw new InvalidOperationException($"{name}: kutilgan xizmat holati qaytmadi.");
    }
}
