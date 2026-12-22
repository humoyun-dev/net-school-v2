using System.Text.Json;
using NetSchool.Device.Helper;

// Task 13 (D08): Ctrl+Alt+Del guard'i. Kutilgan qiymatlar Go `cad.Guard` dan (helper-vectors.json), jurnal namunasi Go yozgan.
internal static class CadChecks
{
    public static async Task RunAsync()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/helper-vectors.json")));
        await Vectors(doc.RootElement.GetProperty("cad"));
        await Journal();
        await Cancel();
    }

    private static string Temp() => Path.Combine(Directory.CreateTempSubdirectory("ns-cad-").FullName, "cad-journal.json");

    private static async Task Vectors(JsonElement vectors)
    {
        var (scenarios, steps, wrongRandom) = (0, 0, new List<string>());
        foreach (var scenario in vectors.EnumerateArray())
        {
            var path = Temp();
            var filter = new FakeFilter();
            var guard = new CadGuard(filter, path);
            var wrong = new List<string>();
            var i = 0;
            foreach (var s in scenario.GetProperty("steps").EnumerateArray())
            {
                bool Flag(string name) => s.TryGetProperty(name, out var v) && v.GetBoolean();
                (filter.Available, filter.Why) = (Flag("available"), s.TryGetProperty("why", out var why) ? why.GetString()! : "");
                (filter.BlockFails, filter.UnblockFails) = (Flag("blockFails"), Flag("unblockFails"));
                filter.Calls.Clear();
                if (s.TryGetProperty("write", out var write)) File.WriteAllText(path, write.GetString());
                switch (s.GetProperty("op").GetString())
                {
                    case "lock": await guard.SetAsync(true); break;
                    case "unlock": await guard.SetAsync(false); break;
                    case "start" or "retry": await guard.RetryAsync(); break;
                    case "probe": await guard.ProbeAsync(); break;
                    case "restart": guard = new CadGuard(filter, path); break;
                    default: throw new InvalidOperationException("noma'lum amal");
                }
                var actual = $"{guard.State}|{guard.Reason}|{string.Join(',', filter.Calls)}|{(File.Exists(path) ? File.ReadAllText(path) : "-")}";
                var journal = s.GetProperty("journal");
                var expected = $"{s.GetProperty("state").GetString()}|{s.GetProperty("reason").GetString()}|"
                    + $"{string.Join(',', s.GetProperty("calls").EnumerateArray().Select(c => c.GetString()))}|{(journal.ValueKind == JsonValueKind.Null ? "-" : journal.GetString())}";
                if (actual != expected) wrong.Add($"qadam {i}: [{actual}] != [{expected}]");
                i++;
                steps++;
            }
            var name = scenario.GetProperty("name").GetString()!;
            if (name == "random") wrongRandom.AddRange(wrong);
            else Check.Eq(string.Join("; ", wrong), "", $"Go CAD vektori: {name}");
            scenarios++;
        }
        Check.Eq(string.Join("; ", wrongRandom.Take(3)), "", "Go tasodifiy CAD ketma-ketliklari bilan bir xil");
        Check.True(scenarios >= 70 && steps >= 500, $"CAD vektorlari to'liq: {scenarios} senariy, {steps} qadam");
    }

    private static async Task Journal()
    {
        var go = File.ReadAllBytes(Check.RepoFile("native/dotnet/NetSchool.Device/checks/fixtures/helper/cad-journal.json"));
        var path = Temp();
        File.WriteAllBytes(path, go);
        var filter = new FakeFilter();
        var guard = new CadGuard(filter, path);
        Check.True(guard.Pending, "Go yozgan cad-journal.json tiklanishi kerak");
        await guard.RetryAsync();
        Check.True(filter.Calls is ["available", "unblock"] && !File.Exists(path), "Go jurnali bo'yicha filtr o'chiriladi");

        byte[]? atBlock = null;
        filter.OnBlock = () => atBlock = File.Exists(path) ? File.ReadAllBytes(path) : null;
        await guard.SetAsync(true);
        Check.True(atBlock != null && atBlock.SequenceEqual(go), "Block'dan OLDIN jurnal Go baytlari bilan yozilgan");
        Check.Eq(Directory.GetFiles(Path.GetDirectoryName(path)!).Length, 1, "vaqtinchalik fayl qolmadi");

        // Jurnal yozilmasa bloklanmaydi.
        filter = new FakeFilter();
        guard = new CadGuard(filter, Path.Combine(Path.GetDirectoryName(path)!, "yo'q", "cad-journal.json"));
        await guard.SetAsync(true);
        Check.True(guard.State == CadGuard.Failed && filter.Calls is ["available"] && guard.Reason.Length > 0, "jurnalsiz Block chaqirilmaydi");
        // Jurnal o'rnida katalog: "yo'q" deb o'ylanmaydi.
        var blocked = Temp();
        Directory.CreateDirectory(blocked);
        Check.True(new CadGuard(new FakeFilter(), blocked).Pending, "o'qib bo'lmaydigan jurnal: Pending");
    }

    private static async Task Cancel()
    {
        var path = Temp();
        var filter = new FakeFilter { Hang = new TaskCompletionSource() };
        var guard = new CadGuard(filter, path);
        using var stop = new CancellationTokenSource();
        var block = guard.SetAsync(true, stop.Token);
        Check.True(!block.IsCompleted && File.Exists(path), "Block davom etyapti, jurnal yozilgan");
        await stop.CancelAsync();
        await block;
        Check.True(guard.State == CadGuard.Failed && File.Exists(path), "to'xtatilgan Block: failed, jurnal qoladi");
        filter.Hang = null;
        await guard.SetAsync(false);
        Check.True(guard.State == CadGuard.Off && !File.Exists(path) && filter.Calls[^1] == "unblock", "keyin baribir qaytariladi");
    }
}

// Go `vBackend`: chaqiruvlar yoziladi.
internal sealed class FakeFilter : IKeyboardFilter
{
    public bool Available = true, BlockFails, UnblockFails;
    public string Why = "";
    public List<string> Calls { get; } = [];
    public Action? OnBlock;
    // Block/Unblock shu vazifa tugaguncha (yoki to'xtatilguncha) osilib turadi.
    public TaskCompletionSource? Hang;

    public Task<(bool Available, string Reason)> AvailableAsync(CancellationToken token)
    {
        Calls.Add("available");
        return Task.FromResult((Available, Why));
    }

    public async Task BlockAsync(CancellationToken token)
    {
        Calls.Add("block");
        OnBlock?.Invoke();
        if (Hang is { } hang) await hang.Task.WaitAsync(token);
        if (BlockFails) throw new IOException("boom");
    }

    public async Task UnblockAsync(CancellationToken token)
    {
        Calls.Add("unblock");
        if (Hang is { } hang) await hang.Task.WaitAsync(token);
        if (UnblockFails) throw new IOException("boom");
    }
}
