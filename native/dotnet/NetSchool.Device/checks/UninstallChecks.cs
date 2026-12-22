using NetSchool.Device.Helper;

// Task 17: o'chirishda cheklovlarni qaytarish. Go `osrules/uninstall_test.go` va `install/profile_test.go` holatlari.
internal static class UninstallChecks
{
    private const string SidA = "S-1-5-21-1-2-3-1001", SidB = "S-1-5-21-1-2-3-1002";

    public static async Task RunAsync()
    {
        Profiles();
        Wallpapers();
        await Steps();
        await Orchestration();
    }

    private sealed class FakeList : IProfileList
    {
        public HashSet<string> Keys = [];
        public Exception? Missing;
        public bool Exists(string key) => Keys.Contains(key);
        public string? ImagePath(string key) => Keys.Contains(key) ? "dir" : null;
        public void Stat(string path)
        {
            if (Missing is { } error) throw error;
        }
    }

    private static void Profiles()
    {
        var list = new FakeList { Keys = [SidA] };
        Check.Eq(UserProfiles.Resolve(list, SidA), Path.Combine("dir", "NTUSER.DAT"), "profil: NTUSER.DAT");
        Check.Eq(UserProfiles.Resolve(list, SidB), null, "kalit yo'q: profil yo'q");
        list.Missing = new FileNotFoundException("yo'q");
        Check.Throws<IOException>(() => UserProfiles.Resolve(list, SidA), "NTUSER.DAT yo'q: profil yo'q deb olinmaydi");
        list.Keys = [SidA + ".bak"];
        Check.Throws<IOException>(() => UserProfiles.Resolve(list, SidA), ".bak: xato");
    }

    // Yuklanmagan hive'ga yozib bo'lmaydi; Load uni ochadi.
    internal sealed class FakeHives : IUserHives
    {
        public readonly HelperChecks.FakeRegistry Registry = new();
        public readonly HashSet<string> Unloaded = [], Gone = [];
        public Exception? ProfileError, LoadError, UnloadError;
        // Profili aniqlanmaydigan SID'lar (`.bak`, tarmoq profili).
        public readonly HashSet<string> Broken = [];
        public bool BrokenLoad;
        public readonly List<string> Calls = [];

        public FakeHives() => Registry.Fail = path => Unloaded.Any(sid => path.StartsWith($@"HKU\{sid}\", StringComparison.Ordinal));
        public bool Loaded(string sid) => !Unloaded.Contains(sid);
        public string? Profile(string sid)
        {
            Calls.Add($"profile {sid}");
            if (ProfileError is { } error) throw error;
            if (Broken.Contains(sid)) throw new IOException($"ProfileList\\{sid}.bak bor");
            return Gone.Contains(sid) ? null : sid + "/NTUSER.DAT";
        }
        public IDisposable Load(string sid, string ntuserDat)
        {
            Calls.Add($"load {ntuserDat}");
            if (LoadError is { } error) throw error;
            if (!BrokenLoad) Unloaded.Remove(sid);
            return new Release(() =>
            {
                Calls.Add($"unload {sid}");
                Unloaded.Add(sid);
                if (UnloadError is { } failed) throw failed;
            });
        }
        private sealed class Release(Action action) : IDisposable
        {
            public void Dispose() => action();
        }
    }

    // A va B qulflangan, A'ning hive'i yuklanmagan.
    private static (FakeHives Hives, string Dir, WallpaperLock Lock) World()
    {
        var dir = Directory.CreateTempSubdirectory("netschool-uninstall-").FullName;
        var hives = new FakeHives();
        var wall = new WallpaperLock(hives.Registry, dir);
        wall.Lock(SidA);
        wall.Lock(SidB);
        hives.Unloaded.Add(SidA);
        return (hives, dir, wall);
    }

    private static string[] Journals(string dir) => [.. Directory.GetFiles(dir, "wallpaper-*.json").Select(Path.GetFileName).Order()!];

    private static void Wallpapers()
    {
        var (hives, dir, wall) = World();
        var said = new List<string>();
        wall.UnlockForUninstall(hives, said.Add);
        Check.Eq(string.Join(", ", hives.Calls), $"profile {SidA}, load {SidA}/NTUSER.DAT, unload {SidA}", "faqat yuklanmagan hive yuklanadi va tushiriladi");
        Check.True(said.Count == 0 && hives.Registry.Values.Count == 0 && Journals(dir).Length == 0, "hammasi qaytadi");

        (hives, dir, wall) = World();
        hives.Gone.Add(SidA);
        wall.UnlockForUninstall(hives, said.Add);
        Check.True(said.Count == 1 && said[0].Contains(SidA) && Journals(dir).Length == 0, "o'chirilgan profil: jurnali tashlanadi va aytiladi");

        var boom = new IOException("band");
        foreach (var (name, set, unloads) in new (string, Action<FakeHives>, bool)[]
        {
            ("profil o'qilmadi", h => h.ProfileError = boom, false),
            ("yuklanmadi", h => h.LoadError = boom, false),
            ("qaytarilmadi", h => h.BrokenLoad = true, true),
        })
        {
            (hives, dir, wall) = World();
            set(hives);
            var error = Check.Throws<PolicyException>(() => wall.UnlockForUninstall(hives, said.Add), name);
            Check.True(error.Message.Contains(SidA) && error.Message.Contains("tizimga kiring") && !error.Message.Contains(SidB), $"{name}: kirish maslahati");
            Check.True(Journals(dir).SequenceEqual([$"wallpaper-{SidA}.json"]) && hives.Registry.Values.Count == 3, $"{name}: A qoladi, B qaytadi");
            Check.Eq(hives.Calls[^1] == $"unload {SidA}", unloads, $"{name}: yuklangan hive tushiriladi");
        }

        (hives, dir, wall) = World();
        hives.UnloadError = boom;
        var unload = Check.Throws<PolicyException>(() => wall.UnlockForUninstall(hives, said.Add), "hive tushmadi: xato");
        Check.True(unload.Message.Contains("band") && !unload.Message.Contains("tizimga kiring"), "tushirish xatosiga kirish maslahati berilmaydi");

        dir = Directory.CreateTempSubdirectory("netschool-uninstall-").FullName;
        hives = new FakeHives();
        hives.Gone.Add(SidA);
        File.WriteAllText(Path.Combine(dir, $"wallpaper-{SidA}.json"), "buzuq");
        var corrupt = Check.Throws<PolicyException>(() => new WallpaperLock(hives.Registry, dir).UnlockForUninstall(hives, said.Add), "buzuq jurnal: xato");
        Check.True(!corrupt.Message.Contains("tizimga kiring") && hives.Calls.Count == 0 && Journals(dir).Length == 1, "buzuq jurnalga tegilmaydi");
    }

    private sealed class Machine : IDisposable
    {
        public readonly string Dir = Directory.CreateTempSubdirectory("netschool-uninstall-").FullName;
        public readonly FakeHives Hives = new();
        public readonly FakeFilter Filter = new();
        public readonly FakeBrowserRegistry Browser = new();
        public readonly OsChecks.FakeAppLocker AppLocker = new() { Start = 2, Running = true };
        public readonly FakeClock Clock = new();

        public IReadOnlyList<(string Name, Func<Task> Restore)> Steps() =>
            Uninstall.Steps(Dir, Hives.Registry, Hives, Filter, Browser, AppLocker, Clock, _ => { });

        public async Task<string> RunAll()
        {
            var failed = new List<string>();
            foreach (var (name, restore) in Steps())
                try { await restore(); }
                catch (Exception e) { failed.Add($"{name}: {e.Message}"); }
            return string.Join("; ", failed);
        }

        public void Dispose() => Directory.Delete(Dir, true);
    }

    private static async Task Steps()
    {
        using (var machine = new Machine())
        {
            var registry = machine.Hives.Registry;
            // Bloklash paytida chiqib ketgan foydalanuvchi: lock siyosati va oboi qulfi uning yuklanmagan hive'ida.
            new PolicyJournal(registry, Path.Combine(machine.Dir, "policy-journal.json")).Apply(SidA);
            new WallpaperLock(registry, machine.Dir).Lock(SidA);
            machine.Hives.Unloaded.Add(SidA);
            File.WriteAllText(Path.Combine(machine.Dir, "cad-journal.json"), "{\"state\":\"blocked\"}");
            var browser = new BrowserJournal(machine.Browser, Path.Combine(machine.Dir, "browser-journal.json"));
            const string key = @"SOFTWARE\Policies\Google\Chrome\URLBlocklist";
            machine.Browser.Write(key, "1", "foreign.example");
            browser.Apply([new BrowserEntry(key, "1", "bad.com", "web.blocked")]);
            var ours = machine.Browser.Names(key).Count;
            var foreign = new AppLockerInstance("MDM_AppLocker_EXE", "boshqa", "x", "<p/>");
            machine.AppLocker.Items = [foreign, new("MDM_AppLocker_EXE", AppLockerRules.ParentId, "ours", "<p/>")];
            File.WriteAllText(Path.Combine(machine.Dir, "applocker-journal.json"), """{"startType":3,"written":["ours"]}""");

            Check.Eq(await machine.RunAll(), "", "hamma qadam o'tadi");
            Check.Eq(registry.Values.Count, 0, "lock siyosati va oboi qulfi qaytadi (yuklanmagan hive yuklab)");
            Check.True(machine.Hives.Unloaded.Contains(SidA), "hive qayta tushiriladi");
            Check.True(machine.Filter.Calls.Contains("unblock") && !File.Exists(Path.Combine(machine.Dir, "cad-journal.json")), "Ctrl+Alt+Del qaytadi");
            Check.True(ours == 2 && machine.Browser.Read(key, "1") as string == "foreign.example" && machine.Browser.Names(key).Count == 1 &&
                !File.Exists(Path.Combine(machine.Dir, "browser-journal.json")), "faqat bizning brauzer yozuvlari o'chadi, begonasi qoladi");
            Check.True(machine.AppLocker.Items.SequenceEqual([foreign]) && machine.AppLocker.Start == 3, "faqat bizning AppLocker yozuvlari o'chadi, AppIDSvc qaytadi");
            Check.Eq(Directory.GetFiles(machine.Dir).Length, 0, "jurnal qolmaydi");
        }
        using (var machine = new Machine())
        {
            machine.AppLocker.Items = [new("MDM_AppLocker_EXE", "boshqa", "x", "<p/>")];
            machine.AppLocker.Files = 0;
            Check.Eq(await machine.RunAll(), "", "hech narsa qo'llanmagan kompyuter: 0");
            Check.True(machine.AppLocker.Calls.Count == 0 && machine.Filter.Calls.Count == 0 && machine.Browser.Writes == 0, "portlarga tegilmaydi");
        }
        using (var machine = new Machine())
        {
            // Jurnal yo'qolgan, lekin bizning MDM yozuvlar qolgan.
            machine.AppLocker.Items = [new("MDM_AppLocker_EXE", AppLockerRules.ParentId, "ours", "<p/>")];
            Check.Eq(await machine.RunAll(), "", "jurnalsiz bizning yozuv");
            Check.Eq(machine.AppLocker.Items.Count, 0, "olib tashlanadi");
        }
        using (var machine = new Machine())
        {
            // Bittasi yiqilsa qolganlari baribir bajariladi, qaytmaganining jurnali qoladi.
            machine.AppLocker.Items = [new("MDM_AppLocker_EXE", AppLockerRules.ParentId, "ours", "<p/>")];
            machine.AppLocker.RemoveError = new InvalidOperationException("bridge");
            File.WriteAllText(Path.Combine(machine.Dir, "applocker-journal.json"), """{"startType":3,"written":["ours"]}""");
            new PolicyJournal(machine.Hives.Registry, Path.Combine(machine.Dir, "policy-journal.json")).Apply(SidA);
            File.WriteAllText(Path.Combine(machine.Dir, "cad-journal.json"), "{}");
            machine.Filter.UnblockFails = true;
            var failed = await machine.RunAll();
            Check.True(failed.Contains("AppLocker: bridge") && failed.Contains("Ctrl+Alt+Del"), "ikkala xato aytiladi");
            Check.Eq(machine.Hives.Registry.Values.Count, 0, "lock siyosati baribir qaytadi");
            Check.True(File.Exists(Path.Combine(machine.Dir, "applocker-journal.json")) && File.Exists(Path.Combine(machine.Dir, "cad-journal.json")), "jurnallar qoladi");
        }
        using (var machine = new Machine())
        {
            // Bitta profil aniqlanmasa ham HKLM qiymati va boshqa foydalanuvchiniki qaytadi.
            var registry = machine.Hives.Registry;
            var journal = new PolicyJournal(registry, Path.Combine(machine.Dir, "policy-journal.json"));
            journal.Apply(SidB);
            machine.Hives.Unloaded.Add(SidB);
            try { journal.Apply(SidA); }
            catch (PolicyException) { }
            machine.Hives.Broken.Add(SidB);
            machine.Hives.Unloaded.Add(SidA);
            Check.True(registry.Values.Keys.Any(k => k.StartsWith("HKLM", StringComparison.Ordinal)), "jurnalda HKLM va ikki foydalanuvchi");
            var failed = await machine.RunAll();
            Check.True(failed.Contains("bloklash siyosati") && failed.Contains(SidB), "aniqlanmagan profil aytiladi");
            Check.True(registry.Values.Count > 0 && registry.Values.Keys.All(k => k.Contains(SidB)), "HKLM va A qaytadi, faqat B qoladi");
            var left = File.ReadAllText(Path.Combine(machine.Dir, "policy-journal.json"));
            Check.True(left.Contains(SidB) && !left.Contains(SidA) && !left.Contains("HKLM"), "jurnalda faqat B");
            Check.True(machine.Hives.Unloaded.Contains(SidA) && machine.Hives.Calls.Contains($"unload {SidA}"), "A'ning hive'i qayta tushiriladi");
        }
        using (var machine = new Machine())
        {
            new PolicyJournal(machine.Hives.Registry, Path.Combine(machine.Dir, "policy-journal.json")).Apply(SidA);
            machine.Hives.Unloaded.Add(SidA);
            machine.Hives.LoadError = new IOException("band");
            Check.True((await machine.RunAll()).Contains("bloklash siyosati") && File.Exists(Path.Combine(machine.Dir, "policy-journal.json")),
                "hive yuklanmasa lock jurnali qoladi va xato aytiladi");
        }
    }

    private sealed class Host : IUninstallHost
    {
        public readonly List<string> Calls = [];
        public bool? Registered = false;
        public bool System = true;
        public bool StepFails;
        public Exception? Stop, Prepare;
        public string Result = "";

        public bool IsLocalSystem() => System;
        public bool? HelperRegistered() => Registered;
        public void StopService()
        {
            Calls.Add("stop");
            if (Stop is { } error) throw error;
        }
        public void StartService() => Calls.Add("start");
        public IReadOnlyList<(string Name, Func<Task> Restore)> Steps()
        {
            Calls.Add("steps");
            if (Prepare is { } error) throw error;
            return
            [
                ("birinchi", () => { Calls.Add("birinchi"); return StepFails ? Task.FromException(new IOException("yuklanmadi")) : Task.CompletedTask; }),
                ("ikkinchi", () => { Calls.Add("ikkinchi"); return Task.CompletedTask; }),
            ];
        }
        public void WriteResult(string text) => (Result, _) = (text, Add("result"));
        public void Report(string message, bool failed) => Calls.Add(failed ? "report xato" : "report");
        private int Add(string call)
        {
            Calls.Add(call);
            return 0;
        }
    }

    private static async Task Orchestration()
    {
        var host = new Host();
        Check.Eq(await Uninstall.RunAsync(host), 0, "muvaffaqiyat: 0");
        Check.Eq(string.Join(", ", host.Calls), "stop, steps, birinchi, ikkinchi, result, report", "xizmat to'xtagach qaytariladi; qayta ishga tushirilmaydi");
        Check.True(host.Result.Contains("ok"), "natija fayli: ok");

        host = new Host { StepFails = true };
        Check.Eq(await Uninstall.RunAsync(host), 1, "qaytmadi: 1");
        Check.Eq(string.Join(", ", host.Calls), "stop, steps, birinchi, ikkinchi, result, report xato, start", "qolgan qadamlar bajariladi, xizmat qayta ishga tushadi");
        Check.True(host.Result.Contains("birinchi: yuklanmadi"), "natija faylida sabab");

        host = new Host { Prepare = new UnauthorizedAccessException("ishonchsiz") };
        Check.True(await Uninstall.RunAsync(host) == 1 && host.Calls.Contains("start") && host.Result.Contains("ishonchsiz"), "tayyorlab bo'lmadi: 1");

        host = new Host { Stop = new TimeoutException("to'xtamadi") };
        Check.True(await Uninstall.RunAsync(host) == 1 && !host.Calls.Contains("steps") && host.Result.Contains("to'xtamadi") && host.Calls[^1] == "start",
            "xizmat to'xtamasa hech narsaga tegilmaydi va u ishlab qoladi");

        // MDM bridge faqat SYSTEM'ga ishlaydi: administrator qo'lda yurgizsa hech narsaga tegilmaydi (`applocker-restore` kabi).
        host = new Host { System = false };
        Check.True(await Uninstall.RunAsync(host) == 1 && !host.Calls.Contains("stop") && !host.Calls.Contains("steps") && !host.Calls.Contains("start") &&
            host.Result.Contains("LocalSystem") && host.Calls.Contains("report xato"), "LocalSystem emas: 1, hech narsa o'zgartirilmaydi");

        host = new Host { Registered = true };
        Check.True(await Uninstall.RunAsync(host) == 0 && !host.Calls.Contains("stop") && !host.Calls.Contains("steps"), "Go helper bor: uning sozlamalariga tegilmaydi (0)");

        host = new Host { Registered = null };
        Check.True(await Uninstall.RunAsync(host) == 1 && !host.Calls.Contains("stop") && !host.Calls.Contains("steps"), "Go helper holati noma'lum: 1");
    }
}
