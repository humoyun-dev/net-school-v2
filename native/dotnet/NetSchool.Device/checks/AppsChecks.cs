using System.Buffers.Binary;
using System.Text;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Kompyuterdagi dasturlar ro'yxati (ADR 0022): yorliq va Uninstall yozuvidan fayl, saralash, faqat o'zgarganda yuborish.
internal static class AppsChecks
{
    private const string Tg = @"C:\Users\Ali\AppData\Roaming\Telegram Desktop\Telegram.exe";
    private const string Publisher = "O=TELEGRAM FZ-LLC, L=DUBAI, S=DUBAI, C=AE";
    private static readonly string[] ProgramFiles = [@"C:\Program Files", @"C:\Program Files (x86)"];
    private static readonly string[] Skip = [@"C:\Windows", @"C:\ProgramData\Package Cache"];

    public static async Task RunAsync()
    {
        Shortcut();
        Uninstall();
        Sorting();
        await Agent();
    }

    private static byte[] Link(string path, bool wide = false, int idList = 10, uint volume = 1)
    {
        var text = wide ? Encoding.Unicode.GetBytes(path + "\0\0") : Encoding.Latin1.GetBytes(path + "\0\0");
        var header = wide ? 0x24 : 0x1C;
        var raw = new byte[0x4C + 2 + idList + header + text.Length];
        void Put(int at, uint value) => BinaryPrimitives.WriteUInt32LittleEndian(raw.AsSpan(at), value);
        Put(0, 0x4C);
        Put(0x14, 3);
        BinaryPrimitives.WriteUInt16LittleEndian(raw.AsSpan(0x4C), (ushort)idList);
        var info = 0x4C + 2 + idList;
        Put(info, (uint)(header + text.Length));
        Put(info + 4, (uint)header);
        Put(info + 8, volume);
        Put(info + (wide ? 0x1C : 0x10), (uint)header);
        // Yo'lning oxirgi qismi (CommonPathSuffix) bo'sh: ikkinchi nol.
        Put(info + (wide ? 0x20 : 0x18), (uint)(header + text.Length - (wide ? 2 : 1)));
        text.CopyTo(raw, info + header);
        return raw;
    }

    private static void Shortcut()
    {
        Check.Eq(AppList.ShortcutTarget(Link(Tg), Encoding.Latin1), Tg, "yorliq: ANSI yo'l");
        Check.Eq(AppList.ShortcutTarget(Link(@"D:\Ўйин\o.exe", wide: true), Encoding.Latin1), @"D:\Ўйин\o.exe", "yorliq: Unicode yo'l");
        Check.Eq(AppList.ShortcutTarget(Link(@"\\server\x.exe"), Encoding.Latin1), null, "yorliq: tarmoq yo'li olinmaydi");
        Check.Eq(AppList.ShortcutTarget(Link(Tg, volume: 2), Encoding.Latin1), null, "yorliq: mahalliy yo'l yo'q");
        var whole = Link(Tg);
        Check.True(Enumerable.Range(0, whole.Length - 1).All(n => AppList.ShortcutTarget(whole.AsSpan(0, n), Encoding.Latin1) == null), "yorliq: kesilgan fayl yiqitmaydi");
        var random = new Random(1);
        for (var i = 0; i < 5_000; i++)
        {
            var broken = (byte[])whole.Clone();
            for (var j = 0; j < 4; j++) broken[random.Next(0x14, broken.Length)] = (byte)random.Next(256);
            AppList.ShortcutTarget(broken, Encoding.Latin1);
        }
        Check.True(true, "yorliq: buzuq baytlar istisno chiqarmaydi");
    }

    private static void Uninstall()
    {
        string? Path(string? icon, string? location) => AppList.UninstallPath(icon, location, @"C:\Windows");
        Check.Eq(Path($"\"{Tg}\",0", null), Tg, "Uninstall: qo'shtirnoq va belgi raqami");
        Check.Eq(Path(Tg, @"C:\Boshqa"), Tg, "Uninstall: belgi ustun");
        Check.Eq(Path(@"C:\Windows\Installer\{A}\i.ico", @"C:\Program Files\X\"), @"C:\Program Files\X\", "Uninstall: MSI belgisi o'rniga papka");
        Check.True(Path(null, null) == null && Path(@"\\s\x.exe", "") == null && Path("x.exe,0", null) == null, "Uninstall: mahalliy yo'l bo'lmasa olinmaydi");
    }

    private static void Sorting()
    {
        AppFile[] files =
        [
            new("Telegram", Tg, "1"), new("Telegram Desktop", Tg.ToUpperInvariant(), "1"), new("Uninstall Telegram", @"C:\Users\Ali\unins000.exe", "1"),
            new("Word", @"C:\Program Files\Office\winword.exe", "1"), new("word", @"C:\program files (x86)\W\w.exe", "1"),
            new("Soxta", @"C:\Program Files Evil\x.exe", "1"), new("cmd", @"C:\Windows\System32\cmd.exe", "1"),
            new("VC++", @"C:\ProgramData\Package Cache\{1}\vc.exe", "1"), new("Python 3.13 (64-bit)", @"C:\Users\Ali\AppData\Local\Package Cache\{2}\python.exe", "1"), new("Hujjat", @"C:\Users\Ali\a.pdf", "1"), new(" \u0007 ", @"D:\a.exe", "1"),
            new("\uFEFF", @"D:\b.exe", "1"), new("Discord", @"C:\Users\Ali\AppData\Local\Discord\Update.exe", "1"),
            new("O'yin", @"D:\Games\g.exe", "1"), new("Yangilagich", @"C:\Users\Ali\u.exe", "1"), new("Noma'lum", @"D:\n.exe", "1"),
        ];
        var (works, probe) = AppList.Split(files, ProgramFiles, Skip);
        Check.Eq(string.Join(",", works), "Word,word", "Program Files'dagilar ro'yxatsiz ishlaydi");
        Check.Eq(string.Join(",", probe.Select(p => p.Name)), "Telegram,Soxta,O'yin,Yangilagich,Noma'lum", "imzosi o'qiladiganlar: takrorsiz, Windows, o'chirgich va yangilagichlarsiz");
        var signatures = new[]
        {
            new AppSignature(Tg, Publisher, "TELEGRAM DESKTOP"), new(@"C:\Users\Ali\u.exe", Publisher.ToLowerInvariant().Replace("o=", "O="), "Telegram Desktop"),
            new(@"D:\Games\g.exe", "", ""), new(@"C:\Program Files Evil\x.exe", "O=X", ""),
        }.ToDictionary(s => s.Path);
        var body = Encoding.UTF8.GetString(AppList.Body(works, probe, signatures));
        Check.Eq(body.Replace("\\u0027", "'"), "{\"apps\":[{\"name\":\"Telegram\",\"works\":false,\"publisher\":\"" + Publisher + "\",\"product\":\"TELEGRAM DESKTOP\"}," +
            "{\"name\":\"Soxta\",\"works\":false,\"publisher\":null,\"product\":null},{\"name\":\"O'yin\",\"works\":false,\"publisher\":null,\"product\":null}," +
            "{\"name\":\"Word\",\"works\":true,\"publisher\":null,\"product\":null}]}", "ro'yxat: imzolisi oldinda, bir mahsulot bir marta, o'qilmagan fayl yo'q, yo'l yuborilmaydi");
        var many = Enumerable.Range(0, 500).Select(i => new string('Я', 70) + i);
        Check.True(AppList.Body(many, [], signatures).Length <= 60_000, "katta ro'yxat hub chegarasiga sig'adi");
    }

    private static async Task Agent()
    {
        var apps = new FakeApps { Files = [new("Telegram", Tg, "1"), new("Word", @"C:\Program Files\w.exe", "1")], Signed = [new(Tg, Publisher, "TELEGRAM DESKTOP")] };
        var agent = new AppsAgent(apps, apps, ProgramFiles, Skip, apps.Log.Add);
        var now = 0L;
        async Task Step(long ms)
        {
            agent.Step(now += ms);
            if (agent.Running is { } job) await job.ContinueWith(_ => { });
            agent.Step(now);
        }
        apps.Error = new IOException("tarmoq yo'q");
        await Step(1);
        Check.True(apps is { Finds: 1, Reads: 1, Sent.Count: 0 } && apps.Log.Count == 1, "hub yo'q: ro'yxat yig'ildi, yuborilmadi");
        apps.Error = null;
        await Step(59_000);
        Check.Eq(apps.Finds, 1, "bir daqiqadan oldin qayta urinilmaydi");
        await Step(2_000);
        Check.True(apps is { Finds: 2, Reads: 1, Sent.Count: 1 }, "qayta yuborildi, imzolar qayta o'qilmadi");
        await Step(15 * 60_000);
        Check.True(apps is { Finds: 3, Reads: 1, Sent.Count: 1 }, "o'zgarmagan ro'yxat qayta yuborilmaydi");
        apps.Files = [new("Telegram", Tg, "2")];
        await Step(15 * 60_000);
        Check.True(apps is { Finds: 4, Reads: 2, Sent.Count: 2 }, "yangilangan fayl imzosi qayta o'qiladi, yangi ro'yxat yuboriladi");
        apps.Files = [];
        apps.Error = new HubException(HubErrorKind.Http, 404, null, null, "yo'q");
        await Step(15 * 60_000);
        await Step(60_000);
        Check.True(apps.Finds == 5 && apps.Log.Count == 1, "eski hub (404): xato yozilmaydi va tez-tez urinilmaydi");
        apps.ReadError = new TimeoutException("skript");
        apps.Files = [new("Yangi", @"D:\y.exe", "1")];
        await Step(15 * 60_000);
        await Step(60_000);
        Check.True(apps.Finds == 6 && apps.Log.Count == 2, "yiqilgan skript har daqiqada qayta yurgizilmaydi");
        // Birinchi sakkiztasi o'qilmasa ham qolgan dasturlar yuboriladi.
        (apps.Error, apps.ReadError, apps.FailReads) = (null, null, 1);
        apps.Files = [.. Enumerable.Range(0, 8).Select(i => new AppFile($"Og'ir {i}", $@"D:\{i}.exe", "1")), new("Telegram", Tg, "3"), new("Word", @"C:\Program Files\w.exe", "1")];
        await Step(15 * 60_000);
        Check.True(apps.Sent[^1].Contains("TELEGRAM DESKTOP") && apps.Sent[^1].Contains("Word") && !apps.Sent[^1].Contains("ir 0") && apps.Log.Count == 3,
            "o'qilmagan bo'lak qolgan ro'yxatni to'xtatmaydi");
        agent.Stop();
        await Step(60 * 60_000);
        Check.True(apps.Finds == 7 && apps.Token.IsCancellationRequested, "to'xtagach yig'ilmaydi, ishlayotgan skript bekor qilinadi");
    }
}

internal sealed class FakeApps : IAppsHub, IInstalledApps
{
    public IReadOnlyList<AppFile> Files = [];
    public IReadOnlyList<AppSignature> Signed = [];
    public Exception? Error, ReadError;
    public int Finds, Reads, FailReads;
    public CancellationToken Token;
    public List<string> Sent { get; } = [];
    public List<string> Log { get; } = [];

    public IReadOnlyList<AppFile> Find()
    {
        Finds++;
        return Files;
    }

    public IReadOnlyList<AppSignature> Signatures(IReadOnlyList<string> paths, CancellationToken stop)
    {
        (Reads, Token) = (Reads + 1, stop);
        return ReadError != null || FailReads-- > 0 ? throw ReadError ?? new TimeoutException("skript") : Signed;
    }

    public Task AppsAsync(byte[] body)
    {
        if (Error != null) return Task.FromException(Error);
        Sent.Add(Encoding.UTF8.GetString(body));
        return Task.CompletedTask;
    }
}
