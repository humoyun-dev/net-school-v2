namespace NetSchool.Device.Helper;

// Snapshot'dagi bitta jarayon. Image — normallashtirilgan to'liq yo'l ("" — o'qilmadi), Created — FILETIME (0 — o'qilmadi).
// Stale: jarayon snapshot boshlanganidan keyin yaratilgan, Toolhelp'dagi ParentPid unga tegishli bo'lmasligi mumkin.
public readonly record struct ProcInfo(uint Pid, uint ParentPid, uint Session, string Image, long Created, bool Stale = false);

// Ruxsat ro'yxati. Yo'llar normallashtirilgan, kataloglar oxiri `\` bilan. Trusted — xizmat jarayonining PID'lari.
public sealed record ProcAllow(string[] NetSchoolDirs, string MeshDir, string[] Images, string[] Kill, uint[] Trusted);

// Go `procguard/decide.go` ning porti (ADR 0014 §4): bloklash paytida o'quvchi sessiyasidagi qaysi jarayon o'ldiriladi.
public static class ProcDecision
{
    private const int MaxDepth = 64;
    // Xizmatdan NetSchool exe'sigacha: xizmat → UI yoki guard (1) → NetSchool.Media.exe (2).
    private const int MaxHelperDepth = 2;

    private static readonly string[] System32Images =
    [
        "conhost.exe", "dwm.exe", "csrss.exe", "fontdrvhost.exe", "ctfmon.exe",
        "LogonUI.exe", "consent.exe", "WerFault.exe", "SystemSettingsBroker.exe",
    ];

    private const string TextInputHost = @"SystemApps\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\TextInputHost.exe";

    // `installDir`: xizmatning o'zi o'rnatilgan katalog (MSI hozir `%ProgramFiles%\NetSchool Student`). Usiz o'z UI'miz
    // begona deb o'ldirilardi. Faqat Program Files ichidagi kichik katalog qabul qilinadi: disk ildizi yoki Program Files'ning
    // o'zi "bizniki" bo'lsa, baseline'dagi hamma dastur o'ldirilardi. Bo'sh ildiz o'tkazib yuboriladi.
    public static ProcAllow DefaultAllow(string programFiles, string systemRoot, string installDir = "", params uint[] trusted)
    {
        var (dirs, mesh, images, kill) = (new List<string>(), "", new List<string>(), new List<string>());
        var pf = Normalize(programFiles).TrimEnd('\\');
        if (pf.Length > 0)
        {
            dirs.Add(pf + @"\netschool\");
            mesh = pf + @"\mesh agent\";
            var own = Normalize(installDir).TrimEnd('\\') + @"\";
            if (own.StartsWith(pf + @"\", StringComparison.Ordinal) && own.Length > pf.Length + 1 && !own.Contains(@"\..\", StringComparison.Ordinal)
                && !dirs.Contains(own))
                dirs.Add(own);
        }
        var root = Normalize(systemRoot).TrimEnd('\\');
        if (root.Length > 0)
        {
            var system32 = root + @"\System32\";
            images.AddRange(System32Images.Select(name => Normalize(system32 + name)));
            images.Add(Normalize(root + @"\" + TextInputHost));
            kill.Add(Normalize(system32 + "taskmgr.exe"));
        }
        return new ProcAllow([.. dirs], mesh, [.. images], [.. kill], trusted);
    }

    // Kichik harf, `/` → `\`, `\\?\` prefiksisiz (`\\?\UNC\` → `\\`).
    public static string Normalize(string path)
    {
        path = path.Replace('/', '\\');
        if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path[8..];
        else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path[4..];
        return path.ToLowerInvariant();
    }

    // true — o'ldirilsin. `baseline` — bloklash boshlanganda sessiyada bo'lgan va hali o'sha jarayon bo'lgan PID'lar (Live),
    // `procs` — joriy snapshot (hamma sessiyalar), yo'llari normallashtirilgan.
    public static bool Decide(in ProcInfo p, uint session, IReadOnlySet<uint> baseline, IReadOnlyDictionary<uint, ProcInfo> procs, ProcAllow allow)
    {
        if (p.Session != session || p.Pid is 0 or 4 || p.Stale) return false;
        var image = p.Image;
        if (InNetSchool(image, allow)) return !HelperChain(p, procs, allow);
        if (InDir(image, allow.MeshDir)) return !MeshChain(p, procs, allow);
        if (allow.Images.Contains(image)) return false;
        if (allow.Kill.Contains(image)) return true;
        if (baseline.Contains(p.Pid)) return false;
        if (image.Length == 0) return true;
        // Faqat shu dasturning o'zi: tirik baseline ajdodgacha zanjirdagi hamma jarayon aynan bir xil exe.
        var visited = new HashSet<uint> { p.Pid };
        var current = p;
        for (var depth = 0; depth < MaxDepth; depth++)
        {
            if (!procs.TryGetValue(current.ParentPid, out var parent) || !visited.Add(parent.Pid) || !TrustedParent(parent, current)
                || parent.Image != image) return true;
            if (baseline.Contains(parent.Pid)) return false;
            current = parent;
        }
        return true;
    }

    public static Dictionary<uint, ProcInfo> Baseline(IReadOnlyDictionary<uint, ProcInfo> procs, uint session) =>
        procs.Values.Where(p => p.Session == session && !p.Stale).ToDictionary(p => p.Pid);

    // PID qayta ishlatilgan bo'lsa (yaratilish vaqti, sessiya yoki yo'l boshqa) u baseline emas.
    public static HashSet<uint> Live(IReadOnlyDictionary<uint, ProcInfo> baseline, IReadOnlyDictionary<uint, ProcInfo> procs) =>
        [.. baseline.Values.Where(was => procs.TryGetValue(was.Pid, out var now) && now.Session == was.Session && now.Created == was.Created
            && now.Image == was.Image).Select(was => was.Pid)];

    private static bool InDir(string image, string dir) => dir.Length > 0 && image.StartsWith(dir, StringComparison.Ordinal);

    private static bool InNetSchool(string image, ProcAllow allow) => allow.NetSchoolDirs.Any(dir => InDir(image, dir));

    // NetSchool exe'si xizmatning bolasi yoki (MaxHelperDepth gacha) NetSchool exe'lari orqali nevarasi.
    private static bool HelperChain(in ProcInfo p, IReadOnlyDictionary<uint, ProcInfo> procs, ProcAllow allow)
    {
        var current = p;
        for (var depth = 0; depth < MaxHelperDepth; depth++)
        {
            if (!procs.TryGetValue(current.ParentPid, out var parent) || parent.Pid == current.Pid || !TrustedParent(parent, current)) return false;
            if (allow.Trusted.Contains(parent.Pid)) return true;
            if (!InNetSchool(parent.Image, allow)) return false;
            current = parent;
        }
        return false;
    }

    // Mesh Agent exe'si faqat Mesh exe'lari orqali session 0'dagi Mesh Agent'ga yetsa yashaydi.
    private static bool MeshChain(in ProcInfo p, IReadOnlyDictionary<uint, ProcInfo> procs, ProcAllow allow)
    {
        var visited = new HashSet<uint> { p.Pid };
        var current = p;
        for (var depth = 0; depth < MaxDepth; depth++)
        {
            if (!procs.TryGetValue(current.ParentPid, out var parent) || !visited.Add(parent.Pid) || !TrustedParent(parent, current)
                || !InDir(parent.Image, allow.MeshDir)) return false;
            if (parent.Session == 0) return true;
            current = parent;
        }
        return false;
    }

    // Ikkala vaqt ma'lum va ota boladan keyin yaratilmagan.
    private static bool TrustedParent(in ProcInfo parent, in ProcInfo child) =>
        !parent.Stale && parent.Created != 0 && child.Created != 0 && parent.Created <= child.Created;
}

// Bitta bloklashning skan holati: baseline va Stale istisnosi. Bitta oqimdan chaqiriladi.
public sealed class ProcRound
{
    private readonly uint _session, _self;
    private readonly ProcAllow _allow;
    private readonly Dictionary<uint, ProcInfo> _baseline;
    private HashSet<(uint, long)> _stale = [];

    public ProcRound(IReadOnlyDictionary<uint, ProcInfo> first, uint session, uint self, ProcAllow allow)
    {
        (_session, _self, _allow) = (session, self, allow);
        _baseline = ProcDecision.Baseline(first, session);
    }

    // Bo'sh baseline bilan guard yoqilmaydi: sessiyadagi hamma narsa "yangi" bo'lib o'ldirilardi.
    public bool HasBaseline => _baseline.Count > 0;

    // Shu snapshot'da o'ldiriladigan PID'lar. `procs` o'zgartiriladi: Stale istisnosi har jarayonga ko'pi bilan bitta scan
    // (soat orqaga ketsa belgi abadiy qolib, jarayon hech qachon baholanmasdi).
    public List<uint> Kills(Dictionary<uint, ProcInfo> procs)
    {
        var stale = new HashSet<(uint, long)>();
        foreach (var p in procs.Values.Where(p => p.Stale).ToList())
        {
            stale.Add((p.Pid, p.Created));
            if (_stale.Contains((p.Pid, p.Created))) procs[p.Pid] = p with { Stale = false };
        }
        _stale = stale;
        var live = ProcDecision.Live(_baseline, procs);
        return [.. procs.Values.Where(p => p.Pid != _self && ProcDecision.Decide(p, _session, live, procs, _allow)).Select(p => p.Pid).Order()];
    }
}
