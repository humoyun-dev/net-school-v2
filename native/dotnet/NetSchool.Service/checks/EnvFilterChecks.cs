using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32;
using NetSchool.Service;

// Go `session/env_test.go` holatlari va .NET kod kiritish o'zgaruvchilari.
internal static class EnvFilterChecks
{
    private static readonly Dictionary<string, string> Folders = new()
    {
        ["ProgramData"] = @"C:\ProgramData",
        ["ALLUSERSPROFILE"] = @"C:\ProgramData",
        ["SystemRoot"] = @"C:\Windows",
        ["windir"] = @"C:\Windows",
        ["ProgramFiles"] = @"C:\Program Files",
        ["ProgramW6432"] = @"C:\Program Files",
        ["CommonProgramFiles"] = @"C:\Program Files\Common Files",
    };

    public static void Run()
    {
        Blocks();
        GoVector();
        DotnetInjection();
        EmptyForced();
    }

    private static string Block(params string[] vars) => string.Concat(vars.Select(v => v + '\0')) + '\0';

    private static void Blocks()
    {
        var parsed = EnvironmentFilter.ParseBlock(Block("=C:=C:\\", @"Path=C:\Windows", "USERNAME=ali", "Ism=Ўзбек", "broken-without-equals", "path=ikkinchi"));
        Check.Eq(string.Join('|', parsed.Select(p => $"{p.Key}={p.Value}")), @"=C:=C:\|Path=C:\Windows|USERNAME=ali|Ism=Ўзбек",
            "blok: yashirin `=C:` saqlanadi, `=`siz satr va takroriy nom (birinchisi qoladi) tashlanadi");
        Check.Eq(EnvironmentFilter.ParseBlock("\0\0").Count, 0, "bo'sh blok (ikki NUL)");
        Check.Eq(EnvironmentFilter.ParseBlock("A=1").GetValueOrDefault("A"), "1", "oxirgi NUL'siz buzilgan blok");
        Check.True(EnvironmentFilter.ParseBlock(Block("a=1"))["A"] == "1", "nom harf kattaligiga qaramaydi");

        var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["A"] = "1", ["Ism"] = "Ўзбек", ["Path"] = @"C:\Windows;C:\Windows\System32",
        };
        var block = EnvironmentFilter.Serialize(vars);
        Check.True(block.EndsWith("\0\0", StringComparison.Ordinal), "blok ikki NUL bilan tugaydi");
        Check.Eq(string.Join('|', EnvironmentFilter.ParseBlock(block).Select(p => $"{p.Key}={p.Value}")),
            @"A=1|Ism=Ўзбек|Path=C:\Windows;C:\Windows\System32", "round trip");
        Check.True(EnvironmentFilter.Serialize(new Dictionary<string, string>()) == "\0\0", "bo'sh ro'yxat — ikki NUL");
    }

    private static void GoVector()
    {
        var user = EnvironmentFilter.ParseBlock(Block(
            "=C:=C:\\",
            "ELECTRON_RUN_AS_NODE=1",
            "electron_enable_logging=1",
            @"NODE_OPTIONS=--require C:\Users\s\x.js",
            @"Node_Extra_CA_Certs=C:\Users\s\ca.pem",
            @"NETSCHOOL_COMPANION_DIR=C:\Users\s\fake",
            @"netschool_companion_state_dir=C:\x",
            @"npm_config_prefix=C:\x",
            "CHROME_HEADLESS=1",
            @"OPENSSL_CONF=C:\x\openssl.cnf",
            @"SSLKEYLOGFILE=C:\x\keys.log",
            "__COMPAT_LAYER=RunAsInvoker",
            @"ProgramData=C:\Users\s\fake",
            @"ALLUSERSPROFILE=C:\Users\s\fake",
            @"SystemRoot=C:\Users\s\win",
            @"windir=C:\Users\s\win",
            @"Path=C:\Users\s\bin;C:\Windows",
            "USERNAME=ali",
            @"TEMP=C:\Users\ali\AppData\Local\Temp",
            "NODEX=keep",
            "MY_ELECTRON_X=keep",
            "broken-without-equals"));
        var system = new Dictionary<string, string> { ["PATH"] = @"C:\Windows\system32;C:\Windows" };
        var got = EnvironmentFilter.ForStudentUi(user, system, Folders);
        string[] want =
        [
            "=C:=C:\\",
            @"ALLUSERSPROFILE=C:\ProgramData",
            @"CommonProgramFiles=C:\Program Files\Common Files",
            "MY_ELECTRON_X=keep",
            "NODEX=keep",
            @"Path=C:\Windows\system32;C:\Windows",
            @"ProgramData=C:\ProgramData",
            @"ProgramFiles=C:\Program Files",
            @"ProgramW6432=C:\Program Files",
            @"SystemRoot=C:\Windows",
            @"TEMP=C:\Users\ali\AppData\Local\Temp",
            "USERNAME=ali",
            @"windir=C:\Windows",
        ];
        Check.Eq(string.Join('|', got.Select(p => $"{p.Key}={p.Value}")), string.Join('|', want), "Go SanitizeEnv vektori (tartiblangan)");
        Check.True(!got.ContainsKey("PATHEXT") && !got.ContainsKey("ComSpec"), "tizim blokida yo'q PATHEXT/ComSpec foydalanuvchidan olinmaydi");
    }

    private static void DotnetInjection()
    {
        var user = new Dictionary<string, string>
        {
            ["DOTNET_STARTUP_HOOKS"] = @"C:\x.dll",
            ["dotnet_startup_hooks"] = @"C:\y.dll",
            ["CORECLR_ENABLE_PROFILING"] = "1",
            ["CORECLR_PROFILER_PATH"] = @"C:\p.dll",
            ["CORECLR_PROFILER"] = "{00000000-0000-0000-0000-000000000001}",
            ["COMPlus_EnableDiagnostics"] = "1",
            ["complus_gcServer"] = "1",
            ["DOTNET_ADDITIONAL_DEPS"] = @"C:\deps",
            ["CORE_LIBRARIES"] = @"C:\lib",
            ["COREHOST_TRACEFILE"] = @"C:\t.log",
            ["WebView2_Additional_Browser_Arguments"] = "--remote-debugging-port=1",
            ["ProgramData"] = @"C:\evil",
            ["PATHEXT"] = ".EVIL",
            ["ComSpec"] = @"C:\evil\cmd.exe",
            ["Path"] = @"C:\evil",
            ["USERPROFILE"] = @"C:\Users\ali",
        };
        var system = new Dictionary<string, string>
        {
            ["Path"] = @"C:\Windows\system32", ["PATHEXT"] = ".COM;.EXE", ["ComSpec"] = @"C:\Windows\system32\cmd.exe",
        };
        var got = EnvironmentFilter.ForStudentUi(user, system, Folders);
        foreach (var name in new[] { "DOTNET_STARTUP_HOOKS", "CORECLR_ENABLE_PROFILING", "CORECLR_PROFILER_PATH", "CORECLR_PROFILER",
                     "COMPlus_EnableDiagnostics", "COMPLUS_GCSERVER", "DOTNET_ADDITIONAL_DEPS", "CORE_LIBRARIES", "COREHOST_TRACEFILE",
                     "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" })
            Check.True(!got.ContainsKey(name), $"{name} olib tashlanadi (harf kattaligidan qat'i nazar)");
        Check.Eq(got["ProgramData"], @"C:\ProgramData", "ProgramData=C:\\evil Known Folder qiymati bilan almashtiriladi");
        Check.Eq(got["Path"], @"C:\Windows\system32", "Path tizim blokidan");
        Check.Eq(got["PATHEXT"], ".COM;.EXE", "PATHEXT tizim blokidan");
        Check.Eq(got["ComSpec"], @"C:\Windows\system32\cmd.exe", "ComSpec tizim blokidan");
        Check.Eq(got["USERPROFILE"], @"C:\Users\ali", "oddiy foydalanuvchi o'zgaruvchisi qoladi");
    }

    private static void EmptyForced()
    {
        // Known Folder o'qilmagan (bo'sh qiymat): o'zgaruvchi umuman bo'lmaydi, foydalanuvchi qiymati ham qolmaydi.
        var got = EnvironmentFilter.ForStudentUi(
            new Dictionary<string, string> { ["ProgramW6432"] = @"C:\Users\s\fake", ["A"] = "1" },
            new Dictionary<string, string>(),
            new Dictionary<string, string> { ["ProgramW6432"] = "" });
        Check.Eq(string.Join('|', got.Select(p => $"{p.Key}={p.Value}")), "A=1", "bo'sh majburiy qiymat o'zgaruvchini olib tashlaydi");
    }

    // Wine/Windows: o'quvchi `setx` bilan yozgan HKCU\Environment bola jarayonga o'tmaydi. Startup hook o'tib ketsa, .NET
    // bola jarayoni mavjud bo'lmagan hook DLL'ini yuklay olmay yiqiladi (7 kodi chiqmaydi).
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        var session = ConsoleSessions.Active();
        Check.True(session != null, $"faol konsol sessiyasi va foydalanuvchisi aniqlandi ({session})");
        string[] planted = ["DOTNET_STARTUP_HOOKS", "COMPlus_EnableDiagnostics", "ProgramData"];
        // `setx` o'quvchining o'z hive'iga yozadi. SYSTEM ostida `Registry.CurrentUser` SYSTEM'niki: sinov bo'sh o'tardi.
        var hive = $@"{session!.UserSid}\Environment";
        using (var env = Registry.Users.CreateSubKey(hive))
        {
            env.SetValue(planted[0], @"C:\evil\hook.dll");
            env.SetValue(planted[1], "0");
            env.SetValue(planted[2], @"C:\evil");
        }
        try
        {
            var launcher = new SessionLauncher(Environment.ProcessPath!);
            // Bola konsol foydalanuvchisi nomidan yozadi, SYSTEM'ning temp katalogi unga yopiq.
            var output = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), $"ns-child-{Guid.NewGuid():N}.txt");
            File.WriteAllText(output, "");
            var acl = new FileInfo(output).GetAccessControl();
            acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(session.UserSid), FileSystemRights.FullControl, AccessControlType.Allow));
            new FileInfo(output).SetAccessControl(acl);
            using (var child = launcher.Start(session!, $"--child-env \"{output}\""))
            {
                await Until(() => child.HasExited, "muhit bola jarayoni tugadi");
                Check.Eq(child.ExitCode, 7, "bola jarayon tozalangan muhit bilan ishga tushdi (startup hook yuklanmadi)");
            }
            var seen = File.ReadAllLines(output).ToDictionary(l => l[..l.IndexOf('=')], l => l[(l.IndexOf('=') + 1)..]);
            File.Delete(output);
            Check.True(seen["DOTNET_STARTUP_HOOKS"] == "" && seen["COMPlus_EnableDiagnostics"] == "", "setx bilan qo'yilgan DOTNET_/COMPlus_ bola jarayonda yo'q");
            Check.Eq(seen["ProgramData"], Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ProgramData Known Folder qiymati");

            using (var sleeper = launcher.Start(session!, "--child-sleep"))
            {
                await Task.Delay(500);
                Check.True(!sleeper.HasExited, "uxlovchi bola ishlamoqda (ijobiy nazorat)");
                sleeper.Kill();
                await Until(() => sleeper.HasExited, "Kill jarayonni to'xtatadi");
            }
            // Open + Launch: UI quvur nomini faqat buyruq qatoridan oladi, server esa to'xtatilgan holda berilgan PID ni kutadi.
            var ui = new PipeStudentUi();
            using (var uiSession = launcher.Open(session!, ui))
            using (uiSession.Launch())
                await Until(() => ui.Connected, "ochilgan UI tasodifiy nomli quvurga ulanadi va PID tekshiruvidan o'tadi");
            await Until(() => !ui.Connected, "UI yopilganda (Job) ulanish tugaydi");

            var orphan = launcher.Start(session!, "--child-sleep");
            var pid = orphan.Id;
            await Task.Delay(500);
            orphan.Dispose();
            await Until(() => Gone(pid), "dastak yopilganda Job (KILL_ON_JOB_CLOSE) bola jarayonni o'ldiradi");
        }
        finally
        {
            using var env = Registry.Users.CreateSubKey(hive);
            foreach (var name in planted) env.DeleteValue(name, false);
        }
    }

    private static bool Gone(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return p.HasExited;
        }
        catch (ArgumentException) { return true; }
    }

    private static async Task Until(Func<bool> condition, string what)
    {
        for (var i = 0; i < 200 && !condition(); i++) await Task.Delay(50);
        Check.True(condition(), what);
    }
}
