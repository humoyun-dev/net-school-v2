using NetSchool.Device.Helper;

// Go `osrules/engine_test.go` va `wallpaper_test.go` holatlari.
internal static partial class OsChecks
{
    private const string Alice = "S-1-5-21-1-2-3-1001", Bob = "S-1-5-21-1-2-3-1002";

    internal sealed class FakeAppBlock : IAppBlock
    {
        public RuleResult? Result = RuleResult.Applied;
        public bool Changed;
        public string? SuspendError, RestoreError;
        public List<string> Calls = [];
        public IReadOnlyList<AllowedApp> Allowed = [];
        public (RuleResult, bool)? Apply(IReadOnlyList<AllowedApp> allowed)
        {
            Calls.Add("apply");
            Allowed = allowed;
            return Result is { } r ? (r, Changed) : null;
        }
        public string? Suspend()
        {
            Calls.Add("suspend");
            return SuspendError;
        }
        public string? Restore()
        {
            Calls.Add("restore");
            return RestoreError;
        }
    }

    internal sealed class FakeWallpaperLock : IWallpaperLock
    {
        public List<string> Calls = [];
        public bool Changed;
        public Exception? Error;
        public bool Lock(string sid)
        {
            Calls.Add("lock " + sid);
            return Error is { } e ? throw e : Changed;
        }
        public void UnlockAll() => Calls.Add("unlockAll");
    }

    internal sealed class EngineRig : IDisposable
    {
        public readonly string Dir = Directory.CreateTempSubdirectory("netschool-os-").FullName;
        public readonly FakeAppBlock Apps = new();
        public readonly FakeWallpaperLock Wall = new();
        public readonly List<string> Log = [];
        public OsEngine Engine = null!;
        public string State => Path.Combine(Dir, "os-state.json");
        public EngineRig() => Restart();
        public void Restart() => Engine = new OsEngine(Apps, Wall, State, Log.Add);
        public void Dispose() => Directory.Delete(Dir, true);
    }

    private static readonly ConsoleUser Student = new(Alice, @"PC\student", false);
    private static readonly ConsoleUser Admin = new(Bob, @"PC\admin", true);
    private static OsRules AllRules => new(true, true, true, []);

    private static string Show((Dictionary<string, RuleResult> Rules, List<string> Repaired) r) =>
        string.Join(' ', r.Rules.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => $"{k.Key[3..]}={Text(k.Value)}")) +
        (r.Repaired.Count > 0 ? " repaired:" + string.Join(',', r.Repaired) : "");

    private static void Engine()
    {
        using (var rig = new EngineRig())
        {
            Check.Eq(Show(rig.Engine.Apply(AllRules, null, false)), "blockAppInstall=applied lockWallpaper=failed/no_user_yet standardUser=failed/no_user_yet",
                "hali hech kim kirmagan");
            Check.Eq(Show(rig.Engine.Apply(AllRules, Student, false)), "blockAppInstall=applied lockWallpaper=applied standardUser=applied", "standart foydalanuvchi");
            Check.Eq(Show(rig.Engine.Apply(AllRules, null, false)), "blockAppInstall=applied lockWallpaper=applied standardUser=applied",
                "chiqib ketgach oxirgi tekshirilgan natija");
            rig.Wall.Calls.Clear();
            Check.Eq(Show(rig.Engine.Apply(AllRules, Admin, false)), "blockAppInstall=applied lockWallpaper=applied standardUser=failed/user_is_admin",
                "administrator: faqat standardUser yiqiladi, oboi unga ham yoziladi");
            Check.Eq(string.Join(',', rig.Wall.Calls), "lock " + Bob, "administrator hive'iga qulf");
            rig.Restart();
            Check.Eq(Show(rig.Engine.Apply(AllRules, null, false)), "blockAppInstall=applied lockWallpaper=applied standardUser=failed/user_is_admin",
                "holat os-state.json dan tiklanadi");

            rig.Wall.Calls.Clear();
            rig.Apps.Calls.Clear();
            rig.Apps.RestoreError = "bridge javob bermadi";
            Check.Eq(Show(rig.Engine.Apply(new(false, false, false, []), Student, false)), "", "o'chirilgan qoida receiptga kirmaydi");
            Check.True(rig.Log.Any(l => l.Contains("bridge javob bermadi")), "qaytarish xatosi logga yoziladi");
            Check.Eq(string.Join(',', rig.Apps.Calls) + " " + string.Join(',', rig.Wall.Calls), "restore unlockAll", "o'chirilgan qoidalar qaytariladi");
        }

        using (var rig = new EngineRig())
        {
            rig.Wall.Error = new PolicyException("hive yuklanmagan");
            Check.Eq(Show(rig.Engine.Apply(AllRules, Student, false)), "blockAppInstall=applied lockWallpaper=failed/apply_failed standardUser=applied", "oboi qulfi yiqildi");
            Check.Eq(rig.Engine.Apply(AllRules, null, false).Rules["os.lockWallpaper"].Code, "apply_failed", "chiqib ketgach oboi xatosi saqlanadi");
            rig.Wall.Error = null;
            rig.Wall.Changed = true;
            Check.True(rig.Engine.Apply(AllRules, Student, false).Repaired.Contains("os.lockWallpaper"), "qayta yozilgan oboi qulfi repaired");
        }

        using (var rig = new EngineRig())
        {
            rig.Apps.Changed = true;
            Check.True(rig.Engine.Apply(AllRules, Student, false).Repaired.Contains("os.blockAppInstall"), "AppLocker drifti repaired");
            Check.Eq(rig.Engine.Apply(AllRules, Student, true).Rules["os.blockAppInstall"].Code, "suspended", "olib turilgan taqiq");
            Check.True(!rig.Engine.Apply(AllRules, Student, false).Repaired.Contains("os.blockAppInstall"), "olib turish tugagach qayta yozish drift emas");
            Check.True(rig.Engine.Apply(AllRules, Student, false).Repaired.Contains("os.blockAppInstall"), "keyingi o'zgarish yana drift");
            rig.Apps.SuspendError = "bridge";
            Check.Eq(rig.Engine.Apply(AllRules, Student, true).Rules["os.blockAppInstall"].Code, "apply_failed", "olib turish yiqildi");
            rig.Apps.Result = RuleResult.Failed("existing_policy");
            Check.Eq(rig.Engine.Apply(AllRules, Admin, false).Rules["os.blockAppInstall"].Code, "existing_policy", "AppLocker kodi admin hukmidan ustun");
            rig.Apps.Result = null;
            var pending = rig.Engine.Apply(AllRules, Student, false);
            Check.True(rig.Engine.Pending && !pending.Rules.ContainsKey("os.blockAppInstall"), "pending: natija yo'q");
            rig.Apps.Result = RuleResult.Applied;
            rig.Engine.Apply(new(false, true, false, [Zoom]), Student, false);
            Check.True(!rig.Engine.Pending && rig.Apps.Allowed.SequenceEqual([Zoom]), "istisnolar AppBlock ga beriladi");
        }

        using (var rig = new EngineRig())
        {
            var unsupported = new OsEngine(null, null, rig.State);
            Check.Eq(Show(unsupported.Apply(AllRules, Student, false)), "blockAppInstall=unsupported lockWallpaper=unsupported standardUser=applied", "port yo'q: unsupported");
        }

        using (var rig = new EngineRig())
        {
            rig.Engine.Apply(AllRules, Student, false);
            Check.Eq(Show(rig.Engine.DetectFailed(Alice, AllRules, false)), "blockAppInstall=applied lockWallpaper=failed/detect_failed standardUser=failed/detect_failed",
                "aniqlash xatosi");
            Check.Eq(rig.Engine.Apply(AllRules, null, false).Rules["os.standardUser"].State, "applied", "o'sha foydalanuvchining natijasi saqlanadi");
            rig.Engine.DetectFailed(Bob, AllRules, false);
            Check.Eq(rig.Engine.Apply(AllRules, null, false).Rules["os.standardUser"].Code, "detect_failed", "boshqa foydalanuvchi: eski natija bekor");
        }

        using (var rig = new EngineRig())
        {
            File.WriteAllText(rig.State, "{buzuq");
            Check.Eq(rig.Engine.Apply(AllRules, null, false).Rules["os.standardUser"].Code, "no_user_yet", "buzuq holat bo'sh deb olinadi");
            rig.Restart();
            File.Delete(rig.State);
            Directory.CreateDirectory(rig.State);
            rig.Engine.Apply(AllRules, Student, false);
            Directory.Delete(rig.State);
            File.WriteAllText(rig.State, """{"console":{"sid":"S-1-5-21-9-9-9-9","name":"x","admin":true}}""");
            rig.Engine.Apply(AllRules, null, false);
            Check.True(File.ReadAllText(rig.State).Contains(Alice), "o'qilmagan holat ustiga yozilmaydi, keyin yangiroq qiymat saqlanadi");
        }

        using (var rig = new EngineRig())
        {
            File.Copy(Sample("os-state.json"), rig.State);
            Check.Eq(Show(rig.Engine.Apply(AllRules, null, false)), "blockAppInstall=applied lockWallpaper=applied standardUser=applied", "Go os-state.json o'qiladi");
            rig.Engine.Apply(AllRules, new(Alice, @"PC\o'quvchi", false), false);
            Check.Eq(File.ReadAllText(rig.State).Length > 0 && File.ReadAllText(rig.State).Contains("\"wallpaper\""), true, "holat yoziladi");
        }
    }

    private static void Wallpapers()
    {
        var dir = Directory.CreateTempSubdirectory("netschool-wallpaper-").FullName;
        try
        {
            var registry = new HelperChecks.FakeRegistry();
            var desktop = $@"HKU\{Alice}\Software\Microsoft\Windows\CurrentVersion\Policies\ActiveDesktop\NoChangingWallPaper";
            var journal = Path.Combine(dir, $"wallpaper-{Alice}.json");
            // Go yozgan jurnal: NoChangingWallPaper avval 0 edi, qolganlari yo'q.
            File.Copy(Sample($"wallpaper-{Alice}.json"), journal);
            foreach (var path in new[] { desktop, $@"HKU\{Alice}\Software\Microsoft\Windows\CurrentVersion\Policies\System\NoDispBackgroundPage", $@"HKU\{Alice}\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer\NoThemesTab" })
                registry.Values[path] = 1;
            var lockPort = new WallpaperLock(registry, dir);
            Check.True(!lockPort.Lock(Alice), "allaqachon qulflangan: o'zgarish yo'q");
            Check.Eq(File.ReadAllText(journal), File.ReadAllText(Sample($"wallpaper-{Alice}.json")), "Go jurnalidagi oldingi qiymatlar saqlanadi");
            registry.Values.Remove(desktop);
            Check.True(lockPort.Lock(Alice), "drift qayta yoziladi");
            Check.True(lockPort.Lock(Bob) && File.Exists(Path.Combine(dir, $"wallpaper-{Bob}.json")), "har foydalanuvchiga alohida jurnal");
            registry.Fail = path => path.StartsWith($@"HKU\{Bob}\", StringComparison.Ordinal);
            Check.Throws<PolicyException>(lockPort.UnlockAll, "yuklanmagan hive: xato");
            Check.True(!File.Exists(journal) && File.Exists(Path.Combine(dir, $"wallpaper-{Bob}.json")), "qaytgani o'chadi, qaytmagani qoladi");
            Check.Eq(registry.Values[desktop], 0u, "oldingi qiymat qaytadi");
            Check.True(registry.Values.Keys.Count(k => k.Contains(Alice)) == 1, "biz qo'shgan qiymatlar o'chadi");
            registry.Fail = null;
            lockPort.UnlockAll();
            Check.Eq(Directory.GetFiles(dir).Length, 0, "hammasi qaytgach jurnal qolmaydi");
            Check.Throws<PolicyException>(() => lockPort.Lock(@"S-1-5-18\..\x"), "yaroqsiz SID");
            File.WriteAllText(journal, """[{"root":"HKLM","key":"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System","name":"HideFastUserSwitching","previous":null,"sid":""}]""");
            Check.Throws<PolicyException>(lockPort.UnlockAll, "oboi jurnali begona (bloklash) qiymatiga tegmaydi");
            File.Delete(journal);
            new WallpaperLock(registry, Path.Combine(dir, "yoq")).UnlockAll();
            Check.True(true, "katalog yo'q: xato emas");
        }
        finally { Directory.Delete(dir, true); }
    }
}
