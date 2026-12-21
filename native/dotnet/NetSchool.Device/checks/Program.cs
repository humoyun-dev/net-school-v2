using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

if (args is not ["--portable"])
{
    Console.Error.WriteLine("Ishlatilishi: DeviceCheck --portable");
    return 64;
}
SignerChecks.Run();
ProfileChecks.Run();
await HubClientChecks.RunAsync();
BackoffChecks.Run();
CapabilityChecks.Run();
OverlayChecks.Run();
await CommandChecks.RunAsync();
await AgentChecks.RunAsync();
return 0;

[JsonSerializable(typeof(JsonNode))]
internal sealed partial class CheckJson : JsonSerializerContext;

internal static class Check
{
    public static void True(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException($"YIQILDI: {name}");
        Console.WriteLine($"OK {name}");
    }

    public static void Eq<T>(T actual, T expected, string name) =>
        True(EqualityComparer<T>.Default.Equals(actual, expected), $"{name} (kutilgan {expected}, olingan {actual})");

    public static T Throws<T>(Action action, string name) where T : Exception
    {
        try { action(); }
        catch (T e) { Console.WriteLine($"OK {name}"); return e; }
        throw new InvalidOperationException($"YIQILDI: {name} (istisno chiqmadi)");
    }

    public static async Task<T> ThrowsAsync<T>(Func<Task> action, string name) where T : Exception
    {
        try { await action(); }
        catch (T e) { Console.WriteLine($"OK {name}"); return e; }
        throw new InvalidOperationException($"YIQILDI: {name} (istisno chiqmadi)");
    }

    // Repo ildizidan nisbiy fayl (nsdotnet /repo ichida, lokal ishga tushirishda yuqoriga qarab qidiriladi).
    public static string RepoFile(string relative)
    {
        for (var dir = new DirectoryInfo(Directory.GetCurrentDirectory()); dir != null; dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, relative);
            if (File.Exists(path)) return path;
        }
        throw new FileNotFoundException(relative);
    }
}
