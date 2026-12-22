using System.Text.Json;
using NetSchool.Device.Helper;

// Task 13 (D08): process guard qarori. Kutilgan qiymatlar Go `procguard` dan (helper-vectors.json).
internal static class ProcChecks
{
    private const uint Student = 2, Service = 400;

    public static void Run()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/helper-vectors.json")));
        Decisions(doc.RootElement.GetProperty("decisions"));
        Baselines(doc.RootElement.GetProperty("baseline"));
        Allows(doc.RootElement.GetProperty("allow"), doc.RootElement.GetProperty("normalize"));
        InstallDir();
        Rounds();
    }

    private static ProcInfo Proc(JsonElement p) => new(p.GetProperty("pid").GetUInt32(), p.GetProperty("parent").GetUInt32(),
        p.GetProperty("session").GetUInt32(), ProcDecision.Normalize(p.GetProperty("image").GetString()!), p.GetProperty("created").GetInt64(),
        p.TryGetProperty("stale", out var stale) && stale.GetBoolean());

    // Go `vMap` kabi: takror PID'da oxirgisi qoladi.
    private static Dictionary<uint, ProcInfo> Procs(JsonElement list)
    {
        var procs = new Dictionary<uint, ProcInfo>();
        foreach (var p in list.EnumerateArray().Select(Proc)) procs[p.Pid] = p;
        return procs;
    }

    private static uint[] Pids(JsonElement list) => [.. list.EnumerateArray().Select(x => x.GetUInt32())];

    private static void Decisions(JsonElement vectors)
    {
        var (named, random, kills, wrongRandom) = (0, 0, 0, new List<string>());
        foreach (var v in vectors.EnumerateArray())
        {
            var procs = Procs(v.GetProperty("procs"));
            var baseline = Pids(v.GetProperty("baseline")).ToHashSet();
            var allow = ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", "", Pids(v.GetProperty("trusted")));
            var expected = Pids(v.GetProperty("kill"));
            var actual = v.GetProperty("procs").EnumerateArray().Select(p => p.GetProperty("pid").GetUInt32())
                .Where(pid => ProcDecision.Decide(procs[pid], Student, baseline, procs, allow)).ToArray();
            kills += expected.Length;
            var name = v.TryGetProperty("name", out var n) ? n.GetString() : null;
            if (string.IsNullOrEmpty(name))
            {
                random++;
                if (!actual.SequenceEqual(expected)) wrongRandom.Add($"#{random}: {string.Join(',', actual)} != {string.Join(',', expected)}");
                continue;
            }
            named++;
            Check.Eq(string.Join(',', actual), string.Join(',', expected), $"Go qaror vektori: {name}");
        }
        Check.Eq(string.Join("; ", wrongRandom.Take(3)), "", $"Go tasodifiy daraxtlari bilan bir xil ({random} ta)");
        Check.True(named >= 19 && random >= 100 && kills > 500, $"qaror vektorlari to'liq: {named} nomli, {random} tasodifiy, {kills} o'ldirish");
    }

    private static void Baselines(JsonElement vectors)
    {
        var (count, wrong, alive) = (0, 0, 0);
        foreach (var v in vectors.EnumerateArray())
        {
            var live = ProcDecision.Live(ProcDecision.Baseline(Procs(v.GetProperty("before")), Student), Procs(v.GetProperty("after")));
            var expected = Pids(v.GetProperty("live"));
            if (!live.SetEquals(expected)) wrong++;
            alive += expected.Length;
            count++;
        }
        Check.True(count == 100 && wrong == 0 && alive > 100, $"Go baseline vektorlari: {count}, {wrong} farq");
    }

    private static void Allows(JsonElement allows, JsonElement normalize)
    {
        foreach (var v in allows.EnumerateArray())
        {
            var (programFiles, systemRoot) = (v.GetProperty("programFiles").GetString()!, v.GetProperty("systemRoot").GetString()!);
            var allow = ProcDecision.DefaultAllow(programFiles, systemRoot);
            Check.True(string.Join('|', allow.NetSchoolDirs) == v.GetProperty("netSchoolDir").GetString() && allow.MeshDir == v.GetProperty("meshDir").GetString()
                && allow.Images.SequenceEqual(v.GetProperty("images").EnumerateArray().Select(x => x.GetString()!))
                && allow.Kill.SequenceEqual(v.GetProperty("kill").EnumerateArray().Select(x => x.GetString()!)),
                $"Go ruxsat ro'yxati: '{programFiles}' '{systemRoot}'");
        }
        var wrong = normalize.EnumerateArray().Where(v => ProcDecision.Normalize(v[0].GetString()!) != v[1].GetString())
            .Select(v => $"{v[0].GetString()} -> {ProcDecision.Normalize(v[0].GetString()!)}").ToArray();
        Check.Eq(string.Join("; ", wrong), "", $"Go yo'l normallashtirishi ({normalize.GetArrayLength()} ta)");
    }

    private static ProcInfo P(uint pid, uint parent, string image, long created, uint session = Student, bool stale = false) =>
        new(pid, parent, session, ProcDecision.Normalize(image), created, stale);

    // B04 MSI `%ProgramFiles%\NetSchool Student` ga o'rnatadi: xizmat ochgan UI va uning bolasi o'ldirilmasligi kerak.
    private static void InstallDir()
    {
        const string root = @"C:\Program Files\NetSchool Student", ui = root + @"\NetSchool.Student.exe", media = root + @"\NetSchool.Media.exe",
            guard = root + @"\Service\NetSchool.Service.exe";
        var procs = new[]
        {
            P(Service, 4, guard, 1, session: 0), P(700, 1, @"C:\Windows\explorer.exe", 2),
            P(900, Service, ui, 10), P(901, 900, media, 11), P(902, Service, guard, 10),
            P(910, 700, ui, 10), P(911, 910, media, 11), P(920, 700, guard, 3),
        }.ToDictionary(p => p.Pid);
        var baseline = new HashSet<uint> { 700, 920 };
        var allow = ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", root, Service);
        uint[] Killed(ProcAllow rules) => [.. procs.Keys.Where(pid => ProcDecision.Decide(procs[pid], Student, baseline, procs, rules)).Order()];
        Check.Eq(string.Join(',', Killed(allow)), "910,911,920",
            "xizmat ochgan UI, Media va guard baseline'siz yashaydi; o'quvchi ochganlari (baseline'dagisi ham) o'ladi");
        Check.Eq(string.Join(',', Killed(ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", "", Service))), "900,901,902,910,911",
            "o'rnatish katalogisiz Go qoidasi o'z UI'mizni o'ldirardi");
        // Butun diskni yoki Program Files'ni "o'zimizniki" deb olish baseline'dagi hamma dasturni o'ldirardi.
        foreach (var bad in new[] { @"C:\", @"C:\Program Files", @"C:\Program Files\", @"D:\NetSchool", "", @"C:\Program FilesX\a", @"C:\Program Files\a\..\.." })
            Check.Eq(ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", bad).NetSchoolDirs.Length, 1, $"o'rnatish katalogi qabul qilinmaydi: '{bad}'");
        Check.Eq(string.Join('|', ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", @"C:\Program Files\NetSchool").NetSchoolDirs),
            @"c:\program files\netschool\", "bir xil katalog takrorlanmaydi");
    }

    private static void Rounds()
    {
        var allow = ProcDecision.DefaultAllow(@"C:\Program Files", @"C:\Windows", "", Service);
        Dictionary<uint, ProcInfo> World(params ProcInfo[] extra)
        {
            var world = new Dictionary<uint, ProcInfo>();
            foreach (var p in new ProcInfo[]
            {
                new(0, 0, 0, "", 0), new(4, 0, 0, "", 0), P(700, 1, @"C:\Windows\explorer.exe", 2), P(800, 700, @"C:\a\chrome.exe", 3),
            }.Concat(extra))
                world[p.Pid] = p;
            return world;
        }
        const string note = @"C:\Windows\System32\notepad.exe";
        var round = new ProcRound(World(), Student, self: 555, allow);
        Check.True(round.HasBaseline && round.Kills(World()).Count == 0, "baseline jarayonlari o'ldirilmaydi");
        Check.Eq(string.Join(',', round.Kills(World(P(900, 700, note, 9), P(901, 700, note, 9, session: 0), P(902, 700, note, 9, session: 3),
            P(555, 700, note, 9), P(4, 700, note, 9), P(0, 700, note, 9)))), "900",
            "faqat o'quvchi sessiyasidagi begona jarayon: o'zimiz, PID 0/4 va boshqa sessiyalar emas");
        Check.True(!new ProcRound(new Dictionary<uint, ProcInfo> { [4] = new(4, 0, 0, "", 0) }, Student, 555, allow).HasBaseline,
            "bo'sh baseline: guard yoqilmasligi kerak (aks holda sessiyadagi hamma narsa o'ladi)");

        // Go TestStaleSkippedOneScanOnly: Stale istisnosi har jarayonga bir scan.
        round = new ProcRound(World(), Student, 555, allow);
        Dictionary<uint, ProcInfo> Stale(long created) => World(P(1400, 700, note, created, stale: true));
        Check.Eq(round.Kills(Stale(100)).Count, 0, "birinchi Stale scan'da jarayon o'tkaziladi");
        Check.Eq(string.Join(',', round.Kills(Stale(100))), "1400", "ikkinchi marta Stale bo'lgan jarayon oddiy qaror bilan o'ladi");
        Check.Eq(string.Join(',', round.Kills(Stale(100))), "1400", "istisno kalitga bir marta");
        Check.Eq(round.Kills(Stale(200)).Count, 0, "boshqa Created yangi kalit");
        round.Kills(World());
        Check.Eq(round.Kills(Stale(200)).Count, 0, "Stale'siz scan'dan keyin eski kalitlar unutiladi");
    }
}
