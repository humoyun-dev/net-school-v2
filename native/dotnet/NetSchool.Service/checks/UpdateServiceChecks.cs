using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Text.Json.Serialization.Metadata;
using System.Text.Json.Serialization;
using System.Text.Json;
using System.Text;
using NetSchool.Device;
using NetSchool.Service;

// Task 18 fix 1: N−1 manbasi (faqat administrator yoza oladigan fayl, o'z vaqtida nusxalash) va o'chirishda yangilanish
// vazifasi.
internal static class UpdateServiceChecks
{
    public static async Task RunAsync()
    {
        await Keep();
        await Cleanup();
        Confirm();
    }

    // Yangilanishni tasdiqlash sharti: ro'yxatdan o'tgan kompyuterda agentning heartbeat'i kerak.
    private static void Confirm()
    {
        var companion = Directory.CreateTempSubdirectory("netschool-confirm-").FullName;
        try
        {
            Check.True(UpdateConfirm.Ready(companion, null), "ro'yxatdan o'tilmagan: helperning o'zi yetarli");
            File.WriteAllText(Path.Combine(companion, "device.json"), "{}");
            Check.True(!UpdateConfirm.Ready(companion, null), "ro'yxatdan o'tgan, agent yo'q: tasdiqlanmaydi");
        }
        finally { Directory.Delete(companion, true); }
    }

    private sealed class Tracked : MemoryStream
    {
        public bool Closed;
        protected override void Dispose(bool disposing)
        {
            Closed = true;
            base.Dispose(disposing);
        }
    }

    private static async Task Keep()
    {
        var said = new List<string>();
        var kept = 0;
        var never = new TaskCompletionSource();
        Task Run(Stream? source, Func<bool> untrusted, Task secured, TimeSpan wait, CancellationToken stopping = default) =>
            InstallSource.KeepAsync(source, untrusted, secured, wait, _ => kept++, said.Add, stopping);

        var source = new Tracked();
        await Run(source, () => false, never.Task, TimeSpan.FromMinutes(1)).WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(kept == 1 && source.Closed, "ishonchli (yoki yo'q) ildiz: darhol nusxalanadi va dastak yopiladi");

        var untrusted = true;
        var secured = new TaskCompletionSource();
        source = new Tracked();
        var pending = Run(source, () => untrusted, secured.Task, TimeSpan.FromMinutes(1));
        await Task.Delay(100);
        Check.True(kept == 1 && !source.Closed && !pending.IsCompleted, "ishonchsiz ildiz: himoyalanguncha nusxa olinmaydi, dastak ushlanadi");
        untrusted = false;
        secured.SetResult();
        await pending.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(kept == 2 && source.Closed, "ildiz himoyalangach nusxalanadi");

        source = new Tracked();
        await Run(source, () => true, never.Task, TimeSpan.FromMilliseconds(100)).WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(kept == 2 && source.Closed && said.Count == 1, "himoya kelmasa dastak qo'yib yuboriladi (Setup o'z staging'ini o'chira olsin)");

        using var stop = new CancellationTokenSource();
        source = new Tracked();
        pending = Run(source, () => true, never.Task, TimeSpan.FromMinutes(5), stop.Token);
        stop.Cancel();
        await pending.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(kept == 2 && source.Closed, "xizmat to'xtayotganda kutilmaydi");

        await Run(null, () => false, never.Task, TimeSpan.Zero);
        Check.Eq(kept, 2, "manba yo'q: hech narsa");
    }

    private static async Task Cleanup()
    {
        var dir = Directory.CreateTempSubdirectory("ns-uncleanup-").FullName;
        var plan = Path.Combine(dir, "plan.json");
        var said = new List<string>();
        var calls = new List<bool>();
        Func<Task> remove = () =>
        {
            calls.Add(File.Exists(plan));
            return Task.CompletedTask;
        };
        try
        {
            await UpdateCleanup.RunAsync(dir, _ => true, remove, said.Add);
            Check.True(calls.Count == 0, "yangilanish bo'lmagan: PowerShell chaqirilmaydi");
            File.WriteAllText(Path.Combine(dir, "driver.ps1"), "x");
            File.WriteAllText(plan, "{}");
            await UpdateCleanup.RunAsync(dir, _ => true, remove, said.Add);
            Check.True(calls.SequenceEqual([true]) && !File.Exists(plan), "avval vazifa to'xtatiladi, keyin reja o'chiriladi");
            File.WriteAllText(plan, "{}");
            await UpdateCleanup.RunAsync(dir, _ => true, () => Task.FromException(new IOException("Task Scheduler")), said.Add);
            Check.True(!File.Exists(plan) && said.Count == 1, "vazifa olinmasa ham reja o'chadi (plansiz drayver hech narsa qilmaydi)");
            File.WriteAllText(plan, "{}");
            await UpdateCleanup.RunAsync(dir, _ => false, remove, said.Add);
            Check.True(File.Exists(plan) && said.Count == 2 && calls.Count == 2, "ishonchsiz katalogda fayl o'chirilmaydi, vazifa baribir olinadi");
            File.Delete(plan);
            Directory.CreateDirectory(plan);
            File.WriteAllText(Path.Combine(plan, "band"), "x");
            var failed = false;
            try { await UpdateCleanup.RunAsync(dir, _ => true, remove, said.Add); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { failed = true; }
            Check.True(failed, "reja o'chmasa o'chirish bekor bo'ladi");
        }
        finally { Directory.Delete(dir, true); }
    }

    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        Rules();
        Source();
        Sharing();
        await UninstallStep();
    }

    // Xizmat `plan.json` ni o'qiyotganda drayver uni o'chirib almashtira olishi kerak (`Move-Item -Force`).
    [SupportedOSPlatform("windows")]
    private static void Sharing()
    {
        var path = Path.Combine(Directory.CreateTempSubdirectory("netschool-share-").FullName, "plan.json");
        try
        {
            File.WriteAllText(path, "{}");
            Exception? refused = null;
            var options = new JsonSerializerOptions { TypeInfoResolver = new DefaultJsonTypeInfoResolver() };
            options.Converters.Add(new WhileOpen(() =>
            {
                try { File.Delete(path); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { refused = e; }
            }));
            JsonFile.Read(path, (JsonTypeInfo<Probe>)options.GetTypeInfo(typeof(Probe)));
            Check.True(refused == null, "o'qilayotgan holat fayli o'chiriladi (delete sharing)");
        }
        finally { Directory.Delete(Path.GetDirectoryName(path)!, true); }
    }

    private sealed record Probe;

    // Deserializatsiya paytida (fayl ochiq turganda) berilgan amalni bajaradi.
    private sealed class WhileOpen(Action action) : JsonConverter<Probe>
    {
        public override Probe Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
        {
            action();
            reader.Skip();
            return new Probe();
        }

        public override void Write(Utf8JsonWriter writer, Probe value, JsonSerializerOptions options) => throw new NotSupportedException();
    }

    // Setup.exe staging'ining haqiqiy deskriptori: SYSTEM (GPO) yaratsa qabul qilinadi, oddiy hisob yaratsa (yoki
    // administratorning o'z SID'i bilan) rad etiladi.
    [SupportedOSPlatform("windows")]
    private static void Rules()
    {
        static string Stage(string caller, string owner) => $"O:{owner}D:P(A;OICI;FA;;;{caller})(A;OICI;FA;;;SY)(A;OICI;GRGX;;;BA)";
        Check.True(DataDir.ReadOnlyForUsers(new RawSecurityDescriptor(Stage("SY", "SY"))), "Setup staging'i (SYSTEM): qabul qilinadi");
        Check.True(!DataDir.ReadOnlyForUsers(new RawSecurityDescriptor(Stage("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1001"))), "oddiy hisob staging'i: rad etiladi");
        Check.True(!DataDir.ReadOnlyForUsers(new RawSecurityDescriptor(Stage("S-1-5-21-1-2-3-500", "BA"))), "hisob SID'iga yozish huquqi: rad etiladi");
    }

    [SupportedOSPlatform("windows")]
    private static void Source()
    {
        var dir = Directory.CreateTempSubdirectory("netschool-source-").FullName;
        var file = Path.Combine(dir, "package.msi");
        Func<string, RawSecurityDescriptor?, bool> all = (_, _) => true;
        static FileStream? Open(string path, Func<string, RawSecurityDescriptor?, bool>? rule)
        {
            try { return DataDir.OpenTrustedSource(path, rule); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) { return null; }
        }
        bool Opens(string path, Func<string, RawSecurityDescriptor?, bool>? rule)
        {
            using var stream = Open(path, rule);
            return stream != null;
        }
        try
        {
            File.WriteAllText(file, "msi");
            if (PipeChecks.IsWine) Check.True(!Opens(file, null), "administrator egaligida bo'lmagan fayl (Wine: foydalanuvchiniki) rad etiladi");
            else Console.WriteLine("SKIP standart qoida bilan haqiqiy fayl: fizik Windows'da");
            using (var source = Open(file, all))
            {
                Check.True(source != null && new StreamReader(source).ReadToEnd() == "msi", "tekshirilgan dastakning o'zi o'qiladi");
                Check.Throws<IOException>(() => new FileStream(file, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete).Dispose(),
                    "ochiq turganda yozib bo'lmaydi");
            }
            using (new FileStream(file, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
                Check.True(!Opens(file, all), "kimdir yozishga ochgan fayl olinmaydi");
            Check.True(!Opens(dir, all) && !Opens(Path.Combine(dir, "yoq.msi"), all), "katalog va yo'q fayl olinmaydi");
            using (var other = DataDir.OpenTrustedSource(file, all, @"Q:\"))
                Check.True(other == null, "tizim hajmida bo'lmagan yo'l olinmaydi");
            Check.True(!Opens(file, (path, _) => path != file), "fayl qoidadan o'tmasa olinmaydi");
            Check.True(!Opens(file, (path, _) => path != dir), "katalogi qoidadan o'tmasa olinmaydi");
            Check.True(CreateHardLinkW(Path.Combine(dir, "boshqa.msi"), file, 0) && !Opens(file, all), "ko'p nomli fayl olinmaydi");
        }
        finally { Directory.Delete(dir, true); }
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateHardLinkW(string name, string existing, nint security);

    // Mahsulot yangilanish o'rtasida o'chirilsa drayver uni qaytarib o'rnatmasin: bu birinchi qaytarish qadami.
    [SupportedOSPlatform("windows")]
    private static async Task UninstallStep()
    {
        var root = Directory.CreateTempSubdirectory("netschool-unstep-").FullName;
        var removed = 0;
        try
        {
            var helper = Directory.CreateDirectory(Path.Combine(root, "helper")).FullName;
            var update = Directory.CreateDirectory(Path.Combine(root, "service", "update")).FullName;
            foreach (var name in new[] { "plan.json", "driver.ps1" }) File.WriteAllText(Path.Combine(update, name), "x");
            var host = new UninstallHost("NetSchoolCheckYoq", helper, _ => true, () =>
            {
                removed++;
                return Task.CompletedTask;
            });
            var steps = host.Steps();
            Check.Eq(steps[0].Name, "o'zini yangilash", "birinchi qadam yangilanishni to'xtatadi");
            await steps[0].Restore();
            Check.True(removed == 1 && !File.Exists(Path.Combine(update, "plan.json")), "vazifa olindi, reja o'chdi");
        }
        finally { Directory.Delete(root, true); }
    }
}
