using System.Text.Json;
using NetSchool.Device.Helper;

// Go `applocker/block_test.go` va `async.go` holatlari: jurnal tartibi, begona siyosatga tegmaslik, drift, olib turish, qaytarish.
internal static partial class OsChecks
{
    internal sealed class FakeAppLocker : IAppLockerSystem
    {
        public int BuildNumber = 22631;
        public bool Domain, Srp, NoStart, Blind;
        public List<AppLockerInstance> Items = [];
        public int? Files;
        public List<AppxPackage> Installed = [new("CN=Microsoft Windows", "Microsoft.Windows.Calculator")];
        public uint Start = 3;
        public bool Running;
        public Exception? InstanceError, RemoveError, RestoreError;
        public Action? OnWrite;
        public List<string> Calls = [];

        public int Build() => BuildNumber;
        public bool DomainJoined() => Domain;
        public bool SrpV2Rules() => Srp;
        public IReadOnlyList<AppLockerInstance> Instances()
        {
            Calls.Add("instances");
            if (InstanceError is { } error) throw error;
            return Blind ? [] : [.. Items];
        }
        public void Write(string instanceId, string policy)
        {
            Calls.Add("write " + instanceId);
            OnWrite?.Invoke();
            Items.RemoveAll(i => i.ParentId == AppLockerRules.ParentId && i.InstanceId == instanceId);
            Items.Add(new(AppLockerRules.ClassOf(instanceId)!, AppLockerRules.ParentId, instanceId, policy));
        }
        public void RemoveOurs()
        {
            Calls.Add("remove");
            if (RemoveError is { } error) throw error;
            if (!Blind) Items.RemoveAll(i => i.ParentId == AppLockerRules.ParentId);
        }
        public int PolicyFiles() => Files ?? Items.Count;
        public IReadOnlyList<AppxPackage> Packages()
        {
            Calls.Add("packages");
            return Installed;
        }
        public (uint StartType, bool Running) Service() => (Start, Running);
        public void StartService()
        {
            Calls.Add("start");
            if (!NoStart) (Start, Running) = (2, true);
        }
        public void RestoreService(uint startType)
        {
            Calls.Add($"restoreService {startType}");
            if (RestoreError is { } error) throw error;
            Start = startType;
        }
        public int Count(string prefix) => Calls.Count(c => c.StartsWith(prefix, StringComparison.Ordinal));
    }

    private sealed class BlockRig : IDisposable
    {
        public readonly string Dir = Directory.CreateTempSubdirectory("netschool-applocker-").FullName;
        public readonly FakeClock Clock = new();
        public readonly FakeAppLocker System = new();
        public readonly List<string> Log = [];
        public readonly AppBlock Block;
        public string Journal => Path.Combine(Dir, "applocker-journal.json");
        public string Snapshot => Path.Combine(Dir, "appx-snapshot.json");
        public BlockRig() => Block = new AppBlock(System, Journal, Snapshot, Clock, Log.Add);
        public string State(IReadOnlyList<AllowedApp>? allowed = null) => Text(Block.Apply(allowed ?? []).Result);
        public void Dispose() => Directory.Delete(Dir, true);
    }

    private static string Text(RuleResult r) => r.Code == null ? r.State : r.State + "/" + r.Code;

    private static readonly AllowedApp Zoom = new("Zoom", "O=Zoom Video", "Zoom");

    private static void Block()
    {
        using (var rig = new BlockRig())
        {
            var beforeWrite = "";
            rig.System.OnWrite = () => beforeWrite = beforeWrite.Length > 0 ? beforeWrite : File.ReadAllText(rig.Journal) + " | " + File.Exists(rig.Snapshot);
            var (result, changed) = rig.Block.Apply([]);
            Check.True(Text(result) == "applied" && !changed, "birinchi qo'llash: applied, drift emas");
            Check.Eq(beforeWrite, """{"startType":3,"written":["EXE","MSI","Script","StoreApps"]} | True""", "jurnal va paketlar ro'yxati birinchi yozuvdan oldin diskda");
            Check.Eq(string.Join(',', rig.System.Calls), "instances,packages,write EXE,write MSI,write Script,write StoreApps,start,instances", "chaqiruvlar tartibi (Go)");
            Check.True(File.ReadAllText(rig.Journal).Contains("\"want\":\""), "kutilgan XML hash'i jurnalda");

            rig.System.Calls.Clear();
            Check.Eq(rig.State(), "applied", "barqaror holat");
            Check.Eq(rig.System.Count("instances"), 0, "5 daqiqa ichida bridge qayta o'qilmaydi");
            rig.Clock.Advance(5 * 60_000);
            rig.System.Calls.Clear();
            Check.Eq(rig.State(), "applied", "5 daqiqadan keyin qayta o'qiladi");
            Check.Eq(string.Join(',', rig.System.Calls), "instances", "mos bo'lsa hech narsa yozilmaydi");

            rig.System.Items.RemoveAll(i => i.InstanceId == "EXE");
            rig.Clock.Advance(5 * 60_000);
            Check.True(rig.Block.Apply([]) is ({ State: "applied" }, true), "drift qayta yoziladi va xabar qilinadi");

            rig.System.Calls.Clear();
            Check.True(rig.Block.Apply([Zoom]) is ({ State: "applied" }, false), "istisno ro'yxati o'zgargani drift emas");
            Check.Eq(string.Join(',', rig.System.Calls.Where(c => c.StartsWith("write"))), "write EXE,write MSI", "faqat Exe va Msi qayta yoziladi");

            rig.System.Installed = [new("CN=Student", "Game")];
            rig.System.Calls.Clear();
            rig.Block.Suspend();
            Check.True(rig.System.Items.Count == 0 && File.Exists(rig.Journal) && File.Exists(rig.Snapshot), "olib turishda qoidalar ketadi, jurnal qoladi");
            Check.True(!File.ReadAllText(rig.Journal).Contains("written"), "olib tashlash tekshirilgach written bo'sh");
            rig.System.Calls.Clear();
            rig.Block.Suspend();
            Check.Eq(rig.System.Calls.Count, 0, "yozilmagan bo'lsa Suspend hech narsa chaqirmaydi");
            Check.Eq(rig.State([Zoom]), "applied", "olib turishdan keyin qayta qo'llanadi");
            Check.True(rig.System.Count("packages") == 0 && !rig.System.Items.Single(i => i.InstanceId == "StoreApps").Policy.Contains("Game"),
                "paketlar ro'yxati birinchisi: keyin o'rnatilgan ilova ruxsat olmaydi");

            rig.System.RestoreError = new InvalidOperationException("access denied");
            rig.System.Calls.Clear();
            rig.Block.Restore();
            Check.True(rig.System.Items.Count == 0 && File.Exists(rig.Journal) && !File.Exists(rig.Snapshot), "xizmat xatosi: qoidalar ketdi, start turi jurnalda qoldi");
            rig.Block.Restore();
            Check.Eq(rig.System.Count("restoreService 3"), 1, "start turi har qadamda qayta urinilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.State();
            rig.Block.Restore();
            Check.True(rig.System.Start == 3 && !File.Exists(rig.Journal) && !File.Exists(rig.Snapshot), "Restore: qoidalar, start turi va jurnal qaytadi");
            rig.System.Calls.Clear();
            rig.Block.Restore();
            rig.Block.Suspend();
            Check.Eq(rig.System.Calls.Count, 0, "jurnalsiz Restore hech narsa qilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.State();
            rig.System.RemoveError = new IOException("bridge");
            Check.Throws<IOException>(rig.Block.Restore, "olib tashlanmasa Restore xato beradi");
            Check.True(File.Exists(rig.Journal) && File.Exists(rig.Snapshot), "olib tashlanmasa jurnal saqlanadi");
            rig.System.RemoveError = null;
            rig.System.Blind = true;
            Check.Throws<InvalidOperationException>(rig.Block.Restore, "bridge ko'rmasa (MDM fayllari bor) soxta muvaffaqiyat yo'q");
            Check.True(File.Exists(rig.Journal), "tasdiqlanmagan olib tashlash jurnalni saqlaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.System.Items.Add(new(AppLockerRules.ClassOf("EXE")!, "./Vendor/MSFT/AppLocker/ApplicationLaunchRestrictions/Intune", "EXE", "x"));
            Check.Eq(rig.State(), "failed/existing_policy", "begona MDM yozuvi");
            rig.Block.RestoreAll();
            Check.True(rig.System.Items.Count == 1 && rig.System.Count("write") == 0 && !File.Exists(rig.Journal), "begona yozuvga tegilmaydi");
        }

        foreach (var (domain, want) in new[] { (false, "failed/existing_policy"), (true, "failed/domain_policy_conflict") })
        {
            using var rig = new BlockRig();
            rig.System.Srp = true;
            rig.System.Domain = domain;
            Check.Eq(rig.State(), want, "SrpV2 qoidalari bor: " + want);
            Check.Eq(rig.System.Calls.Count, 0, "SrpV2 da hech narsa yozilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.System.BuildNumber = 18363;
            Check.Eq(rig.State(), "unsupported/os_version", "eski build");
            Check.Eq(rig.System.Calls.Count, 0, "eski build'da hech narsa chaqirilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.System.Files = 2;
            Check.Eq(rig.State(), "failed/existing_policy", "birinchi yozuvdan oldingi MDM fayllari begona");
            Check.True(rig.System.Count("write") == 0 && !File.Exists(rig.Journal), "begona fayllarda yozilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.System.Installed = [new("", "x")];
            Check.Eq(rig.State(), "failed/applocker_unavailable", "bo'sh paketlar ro'yxati");
            Check.True(rig.System.Count("write") == 0 && !File.Exists(rig.Journal), "bo'sh ro'yxatda hech narsa yozilmaydi");
        }

        using (var rig = new BlockRig())
        {
            rig.System.NoStart = true;
            Check.Eq(rig.State(), "failed/applocker_unavailable", "AppIDSvc ishlamasa applied emas");
            Check.True(File.ReadAllText(rig.Journal).Contains("written"), "yozilgan qoidalar jurnalda");
        }

        using (var rig = new BlockRig())
        {
            rig.System.InstanceError = new TimeoutException("powershell");
            Check.Eq(rig.State(), "failed/applocker_unavailable", "bridge xatosi");
            rig.System.InstanceError = null;
            Check.Eq(rig.State(), "failed/applocker_unavailable", "5 daqiqagacha qayta urinilmaydi");
            Check.Eq(rig.System.Count("instances"), 1, "bridge bir marta chaqirilgan");
            rig.Clock.Advance(5 * 60_000);
            Check.Eq(rig.State(), "applied", "5 daqiqadan keyin qayta urinish");
        }

        using (var rig = new BlockRig())
        {
            foreach (var id in new[] { "EXE", "MSI" }) rig.System.Items.Add(new(AppLockerRules.ClassOf(id)!, AppLockerRules.ParentId, id, "<x/>"));
            Check.Eq(rig.State(), "applied", "jurnalsiz bizning yozuvlar o'zimizniki deb olinadi");
            Check.True(File.ReadAllText(rig.Journal).Contains("written"), "olingan yozuvlar jurnalda");
        }

        using (var rig = new BlockRig())
        {
            rig.System.Items.Add(new(AppLockerRules.ClassOf("EXE")!, AppLockerRules.ParentId, "EXE", "<x/>"));
            rig.Block.RestoreAll();
            Check.True(rig.System.Items.Count == 0 && !File.Exists(rig.Journal), "RestoreAll jurnalsiz ham bizning yozuvlarni olib tashlaydi");
        }

        using (var rig = new BlockRig())
        {
            File.WriteAllText(rig.Journal, "{buzuq");
            Check.Eq(rig.State(), "failed/applocker_unavailable", "buzuq jurnal 'yo'q' deb o'qilmaydi");
            Check.Throws<InvalidDataException>(rig.Block.RestoreAll, "buzuq jurnalda qaytarish xato beradi");
            Check.Eq(File.ReadAllText(rig.Journal), "{buzuq", "buzuq jurnal o'zgartirilmaydi");
        }
    }

    // Go yozgan jurnal va paketlar ro'yxati aynan o'sha format bilan o'qiladi (migratsiya).
    private static void GoJournal(JsonElement vectors)
    {
        using var rig = new BlockRig();
        File.Copy(Sample("applocker-journal.json"), rig.Journal);
        File.Copy(Sample("appx-snapshot.json"), rig.Snapshot);
        var allowed = vectors.GetProperty("applocker")[1].GetProperty("allowed").Deserialize<List<AllowedApp>>(Web)!;
        var before = File.ReadAllText(rig.Journal);
        rig.System.Installed = [new("CN=Student", "Game")];
        Check.True(rig.Block.Apply(allowed) is ({ State: "applied" }, true), "Go jurnalidan keyin yo'qolgan qoidalar drift sifatida qayta yoziladi (want hash bir xil)");
        Check.True(File.ReadAllText(rig.Journal) == before && rig.System.Count("packages") == 0, "Go jurnali va paketlar ro'yxati o'zgarmaydi");
        rig.Block.Restore();
        Check.True(rig.System.Items.Count == 0 && rig.System.Start == 3 && !File.Exists(rig.Journal), "Go jurnali bo'yicha qaytarish (AppIDSvc start turi 3)");
    }

    private static async Task AsyncBlock()
    {
        using var rig = new BlockRig();
        var async = new AsyncAppBlock(rig.Block, rig.Clock);
        async Task<string> Next(IReadOnlyList<AllowedApp> allowed)
        {
            await async.Completion;
            return async.Apply(allowed) is { } r ? Text(r.Result) + (r.Changed ? "+drift" : "") : "pending";
        }
        using var gate = new ManualResetEventSlim();
        rig.System.OnWrite = () => gate.Wait(TimeSpan.FromSeconds(30));
        Check.True(async.Apply([]) == null, "birinchi qo'llash: pending");
        rig.Clock.Advance(5 * 60_000);
        Check.Eq(async.Apply([]) is { } late ? Text(late.Result) : "pending", "failed/applocker_unavailable", "5 daqiqadan keyin pending o'rniga failed");
        gate.Set();
        Check.Eq(await Next([]), "applied", "ish tugagach natija beriladi");
        rig.System.OnWrite = null;
        await async.Completion;
        Check.True(async.Apply([Zoom]) == null, "ro'yxat o'zgarsa eski applied berilmaydi");
        Check.Eq(await Next([Zoom]), "applied", "yangi ro'yxat tekshirilgach applied");
        await async.Completion;
        rig.System.RemoveError = new IOException("bridge");
        Check.Eq(async.Suspend(), null, "Suspend darhol qaytadi");
        await async.Completion;
        Check.True(async.Suspend()?.Contains("bridge") == true, "fondagi olib tashlash xatosi keyingi chaqiruvda");
        await async.Completion;
        rig.System.RemoveError = null;
        Check.True(async.Apply([Zoom]) == null, "olib turishdan keyin eski applied bekor");
        await async.Completion;
        Check.Eq(await Next([Zoom]), "applied", "qayta qo'llandi");
        await async.Completion;
        using var held = new ManualResetEventSlim();
        rig.System.OnWrite = () => held.Wait(TimeSpan.FromSeconds(30));
        rig.System.Items.Clear();
        rig.Clock.Advance(5 * 60_000);
        async.Apply([Zoom]);
        async.Suspend();
        held.Set();
        await async.Completion;
        async.Pump();
        await async.Completion;
        Check.Eq(rig.System.Items.Count, 0, "qo'llash paytida so'ralgan olib turish darhol keyin bajariladi");
    }
}
