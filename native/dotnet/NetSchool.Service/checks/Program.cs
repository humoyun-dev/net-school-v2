using System.IO.Pipes;
using System.Text.Json;
using System.Text.Json.Nodes;
using NetSchool.Device.Ipc;

// ServiceCheck --portable                 Linux konteynerda (nsdotnet run) yoki Wine'da
// ServiceCheck --windows                  Wine/Windows: nomli quvur, SDDL, sessiyada ishga tushirish
// ServiceCheck --publish-dir <katalog>    Student publish natijasidagi runtimeconfig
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
        return 0;
    case ["--guard"]:
        await GuardChecks.RunAsync();
        await LockdownChecks.RunAsync();
        return 0;
    case ["--windows"] when OperatingSystem.IsWindows():
        await PipeChecks.RunWindowsAsync();
        await EnvFilterChecks.RunWindowsAsync();
        LegacyGateChecks.RunWindows();
        await GuardChecks.RunAsync();
        await GuardChecks.RunWindowsAsync();
        await LockdownChecks.RunAsync();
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
