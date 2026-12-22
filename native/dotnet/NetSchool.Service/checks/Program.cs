using System.IO.Pipes;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device.Ipc;

// ServiceCheck --portable                 Linux konteynerda (nsdotnet run) yoki Wine'da
// ServiceCheck --windows                  Wine/Windows: nomli quvur, SDDL, sessiyada ishga tushirish. Haqiqiy Windows'da ikki marta:
//                                         ko'tarilgan administrator va SYSTEM (har biri ikkinchisining qismini SKIP qiladi)
// ServiceCheck --publish-dir <katalog>    Student publish natijasidagi runtimeconfig
// ServiceCheck --duties                   Faqat Task 16 (msiexec, Event Log chegarasi, hisoblar, uyqu, MeshAgent)
// ServiceCheck --web | --web-windows      Faqat Task 15 (native host, web quvuri, brauzer reyestri); ular `--portable`/`--windows` ichida ham
switch (args)
{
    case ["--portable"]:
        EnvFilterChecks.Run();
        SupervisorChecks.Run();
        LegacyGateChecks.RunPortable();
        await PipeChecks.RunPortableAsync();
        await UiWatchdogChecks.RunAsync();
        await LegacyGateChecks.RunAsync();
        await GuardChecks.RunAsync();
        await LockdownChecks.RunAsync();
        await WebServiceChecks.RunPortableAsync();
        await DutyServiceChecks.RunPortableAsync();
        SetupServiceChecks.RunPortable();
        await CutoverChecks.RunAsync();
        await UpdateServiceChecks.RunAsync();
        return 0;
    case ["--update"]:
        await UpdateServiceChecks.RunAsync();
        if (OperatingSystem.IsWindows()) await UpdateServiceChecks.RunWindowsAsync();
        return 0;
    case ["--cutover"]:
        await CutoverChecks.RunAsync();
        if (OperatingSystem.IsWindows()) await CutoverChecks.RunWindowsAsync();
        return 0;
    case ["--tighten-link", var root] when OperatingSystem.IsWindows():
        CutoverChecks.TightenLink(root);
        return 0;
    case ["--probe-msi", var msi, var number] when OperatingSystem.IsWindows():
        CutoverChecks.Probe(msi, long.Parse(number));
        return 0;
    case ["--setup"]:
        SetupServiceChecks.RunPortable();
        if (OperatingSystem.IsWindows()) SetupServiceChecks.RunWindows();
        return 0;
    case ["--junction", var dir] when OperatingSystem.IsWindows():
        SetupServiceChecks.RunJunction(dir);
        return 0;
    case ["--duties"]:
        await DutyServiceChecks.RunPortableAsync();
        if (OperatingSystem.IsWindows()) await DutyServiceChecks.RunWindowsAsync();
        return 0;
    case ["--web"]:
        await WebServiceChecks.RunPortableAsync();
        return 0;
    case ["--web-windows"] when OperatingSystem.IsWindows():
        await WebServiceChecks.RunPortableAsync();
        await WebServiceChecks.RunWindowsAsync();
        return 0;
    case ["--guard"]:
        await GuardChecks.RunAsync();
        await LockdownChecks.RunAsync();
        return 0;
    case ["--windows"] when OperatingSystem.IsWindows():
        // Haqiqiy Windows'da bitta hisob hammasini o'tkaza olmaydi. Wine'da bitta foydalanuvchi bor va hammasi yuradi.
        if (!PipeChecks.IsWine && NetSchool.Service.ProcessSecurity.IsLocalSystem())
        {
            Console.WriteLine("SKIP quvur, guard, reyestr, skaner, brauzer, o'rnatish va yangilash tekshiruvlari: SYSTEM ostida guard rejimi " +
                "osilib qoladi va skaner session 0 jarayonlarini o'ldiradi (ko'tarilgan administrator yurishi)");
            await EnvFilterChecks.RunWindowsAsync();
            // `psexec -s` session 0 da ishlaydi: guard yo'li o'quvchi (konsol) sessiyasiga sinaladi.
            GuardChecks.SystemLaunch(NetSchool.Service.ConsoleSessions.Active()!.Id);
            return 0;
        }
        await PipeChecks.RunWindowsAsync();
        if (PipeChecks.IsWine) await EnvFilterChecks.RunWindowsAsync();
        else Console.WriteLine("SKIP sessiyada ishga tushirish va muhit filtri: WTSQueryUserToken LocalSystem talab qiladi (SYSTEM yurishi)");
        LegacyGateChecks.RunWindows();
        await GuardChecks.RunAsync();
        await GuardChecks.RunWindowsAsync();
        await LockdownChecks.RunAsync();
        await WebServiceChecks.RunPortableAsync();
        await WebServiceChecks.RunWindowsAsync();
        await DutyServiceChecks.RunPortableAsync();
        await DutyServiceChecks.RunWindowsAsync();
        SetupServiceChecks.RunPortable();
        SetupServiceChecks.RunWindows();
        await CutoverChecks.RunAsync();
        await CutoverChecks.RunWindowsAsync();
        await UpdateServiceChecks.RunAsync();
        await UpdateServiceChecks.RunWindowsAsync();
        // Oxirida: skaner ishlayotganda ochilgan har qanday yangi jarayonni o'ldiradi.
        await LockdownChecks.RunWindowsAsync();
        return 0;
    case ["--publish-dir", var dir]:
        PublishChecks.Run(dir);
        return 0;
    // EnvFilterChecks.RunWindowsAsync ishga tushiradigan bola jarayon: o'z muhitini faylga yozadi.
    case ["--child-env", var output]:
        File.WriteAllLines(output, new[] { "DOTNET_STARTUP_HOOKS", "COMPlus_EnableDiagnostics", "ProgramData", "Path" }
            .Select(n => $"{n}={Environment.GetEnvironmentVariable(n)}"));
        return 7;
    // EnvFilterChecks.RunWindowsAsync ochadigan "UI": xizmat bergan quvur nomiga ulanadi va hello yuboradi.
    case ["--pipe", var name]:
        using (var link = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous))
        {
            await link.ConnectAsync(10_000);
            await PipeFrame.WriteAsync(link, new HelloMessage { Version = "check" }, ReadOnlyMemory<byte>.Empty);
            var buffer = new byte[4096];
            while (await link.ReadAsync(buffer) > 0) { }
        }
        return 0;
    // WebServiceChecks: "chrome.exe" nusxasi haqiqiy xizmat exe'sini ochadi, u o'z ota-bobosini tekshiradi.
    case ["--spawn", var exe, var output]:
        using (var child = System.Diagnostics.Process.Start(exe, ["--identify", output])) await child.WaitForExitAsync();
        return 0;
    case ["--identify", var output] when OperatingSystem.IsWindows():
        File.WriteAllText(output, NetSchool.Service.WebPipeServer.Identify((uint)Environment.ProcessId,
            (uint)System.Diagnostics.Process.GetCurrentProcess().SessionId) ?? "rad");
        return 0;
    case ["--child-sleep"]:
        await Task.Delay(TimeSpan.FromMinutes(2));
        return 0;
    default:
        Console.Error.WriteLine("Ishlatilishi: ServiceCheck --portable | --windows | --publish-dir <katalog>");
        return 64;
}

internal static class PublishChecks
{
    // Startup hook o'chirilgan: foydalanuvchi muhitidagi DOTNET_STARTUP_HOOKS himoyalangan UI ichida kod yuklay olmaydi.
    public static void Run(string dir)
    {
        var path = Path.Combine(dir, "NetSchool.Student.runtimeconfig.json");
        var config = JsonNode.Parse(File.ReadAllText(path), documentOptions: new JsonDocumentOptions { AllowTrailingCommas = false });
        var supported = config?["runtimeOptions"]?["configProperties"]?["System.StartupHookProvider.IsSupported"];
        Check.True(supported?.GetValueKind() == JsonValueKind.False, $"{path}: System.StartupHookProvider.IsSupported = false");
    }
}
