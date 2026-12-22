using System.Text.Json;
using NetSchool.Device;

// Companion `capabilityReport` vektorlari: JSON matni (kalit tartibi bilan) baytma-bayt mos kelishi kerak.
internal static class CapabilityChecks
{
    public static void Run()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/companion-vectors.json")));
        var count = 0;
        foreach (var v in doc.RootElement.GetProperty("capabilityReport").EnumerateArray())
        {
            var facts = Facts(v.GetProperty("facts"));
            Check.Eq(Capabilities.Build(facts).ToJsonString(), v.GetProperty("report").GetString()!, $"capability hisoboti: {v.GetProperty("name").GetString()}");
            count++;
        }
        Check.Eq(count, 10, "o'nta PlatformFacts kombinatsiyasi");

        var report = Capabilities.Build(new PlatformFacts(PlatformKind.Windows, "x64"));
        Check.True(report["capabilities"]!.AsObject().All(c => c.Key != "remote.desktop"), "remote.desktop Companion hisobotida yo'q");
        Check.True(Capabilities.Build(new PlatformFacts(PlatformKind.Windows, "x64")).ToJsonString() == report.ToJsonString(), "hisobot barqaror: bir xil faktlar bir xil matn");

        // Task 4/11 vektorlari: fayl tuzilishi to'liq.
        Check.True(doc.RootElement.GetProperty("safeName").GetArrayLength() >= 10, "safeName vektorlari mavjud (Task 11)");
        Check.True(doc.RootElement.GetProperty("i18nKeys").EnumerateObject().Select(p => p.Name).Order().SequenceEqual(["en", "ru", "uz"]), "i18n kalitlari uch til uchun mavjud (Task 4)");
    }

    // Vektordagi Companion faktlari (`platform: win32`) .NET enumlariga.
    private static PlatformFacts Facts(JsonElement f)
    {
        string? Text(JsonElement e, string name) => e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
        HardLockFacts? hard = f.TryGetProperty("hardLock", out var h) ? new HardLockFacts(h.GetProperty("enforced").GetBoolean(), Text(h, "reason")) : null;
        return new PlatformFacts(
            Text(f, "platform") switch { "win32" => PlatformKind.Windows, "darwin" => PlatformKind.MacOs, "linux" => PlatformKind.Linux, _ => PlatformKind.Other },
            Text(f, "arch")!,
            Text(f, "sessionType") switch { "x11" => SessionKind.X11, "wayland" => SessionKind.Wayland, _ => null },
            Text(f, "screenAccess") switch { "granted" => ScreenAccess.Granted, "denied" => ScreenAccess.Denied, "not-determined" => ScreenAccess.NotDetermined, _ => ScreenAccess.Unknown },
            hard,
            Text(f, "webFilter") switch { "available" => WebFilterFact.Available, "requires_setup" => WebFilterFact.RequiresSetup, _ => null },
            Text(f, "recording") switch { "available" => RecordingFact.Available, "capture_failed" => RecordingFact.CaptureFailed, _ => null },
            Text(f, "recordingFailure"));
    }
}
