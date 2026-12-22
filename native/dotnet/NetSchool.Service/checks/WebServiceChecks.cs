using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Service;

internal sealed class FakeWebPipe : IWebPipe
{
    public Session? Last;
    public void Move(Session? session) => Last = session;
}

// Native messaging host (Go `host_test.go`, `verify_test.go` vektorlari), web quvuri serveri va brauzer reyestri.
internal static class WebServiceChecks
{
    private const string Origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);

    public static async Task RunPortableAsync()
    {
        Invocation();
        Allowed();
        await RelayAsync();
    }

    private static void Invocation()
    {
        Check.True(NativeHost.IsInvocation([Origin]) && NativeHost.IsInvocation([Origin, "--parent-window=0"]), "native host rejimi: origin argumenti");
        foreach (string[] args in new string[][] { [], ["run"], ["--guard"], ["version", Origin] })
            Check.True(!NativeHost.IsInvocation(args), $"native host rejimi emas: [{string.Join(' ', args)}]");
        Check.True(NativeHost.Trusted(100, 100), "quvur serveri NetSchoolStudent jarayoni");
        Check.True(!NativeHost.Trusted(100, 0) && !NativeHost.Trusted(0, 0), "xizmat PID 0: ishonilmaydi");
        Check.True(!NativeHost.Trusted(101, 100), "boshqa jarayon serveri rad etiladi");
    }

    private static void Allowed()
    {
        var dir = Directory.CreateTempSubdirectory("ns-host-").FullName;
        try
        {
            var path = Path.Combine(dir, "uz.netschool.web.json");
            Check.True(!NativeHost.Allowed(Origin, path), "manifest yo'q: host ishlamaydi");
            File.WriteAllBytes(path, BrowserPlan.HostManifest(@"C:\x.exe", new string('a', 32), null));
            Check.True(NativeHost.Allowed(Origin, path), "manifestdagi origin");
            Check.True(!NativeHost.Allowed("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/", path), "begona kengaytma origin'i rad etiladi");
            File.WriteAllText(path, "{");
            Check.True(!NativeHost.Allowed(Origin, path), "buzuq manifest: host ishlamaydi");
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    // Ikki tomonlama kanal: nomli quvur juftligi (Linux'da Unix soket).
    private static async Task<(NamedPipeServerStream Test, NamedPipeClientStream Host)> PairAsync()
    {
        var name = "ns-nh-" + Guid.NewGuid().ToString("N")[..12];
        var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await Task.WhenAll(server.WaitForConnectionAsync(), client.ConnectAsync(5_000));
        return (server, client);
    }

    private static byte[] Frame(string json)
    {
        var body = Encoding.UTF8.GetBytes(json);
        return [.. BitConverter.GetBytes(body.Length), .. body];
    }

    private static async Task<string?> ReadFrameAsync(Stream stream)
    {
        var header = new byte[4];
        if (await stream.ReadAtLeastAsync(header, 4, throwOnEndOfStream: false).AsTask().WaitAsync(Wait) < 4) return null;
        var body = new byte[BitConverter.ToInt32(header)];
        await stream.ReadExactlyAsync(body).AsTask().WaitAsync(Wait);
        return Encoding.UTF8.GetString(body);
    }

    private static async Task RelayAsync()
    {
        // Brauzer -> (stdin) host (stdout) -> brauzer; host <-> xizmat quvuri.
        {
            var (browserIn, stdin) = await PairAsync();
            var (browserOut, stdout) = await PairAsync();
            var (service, pipe) = await PairAsync();
            var dialed = 0;
            var run = NativeHost.RunAsync(stdin, stdout, () => Interlocked.Increment(ref dialed) == 1 ? pipe : throw new IOException("yo'q"), TimeSpan.FromMilliseconds(50));
            var reader = new StreamReader(service, Encoding.UTF8);

            await service.WriteAsync("{\"type\":\"policy\",\"baseline\":null}\n"u8.ToArray());
            Check.Eq(await ReadFrameAsync(browserOut), """{"type":"policy","baseline":null}""", "quvur qatori kengaytmaga kadr bo'lib boradi");
            foreach (var bad in new[] { "[1,2]", "{", "\"satr\"" }) await browserIn.WriteAsync(Frame(bad));
            await browserIn.WriteAsync(Frame("{\"type\":\n\"applied\"}"));
            Check.Eq(await reader.ReadLineAsync().WaitAsync(Wait), """{"type":"applied"}""", "kengaytma xabari bitta JSON obyekt qatori (boshqasi tashlanadi)");

            service.Dispose();
            Check.Eq(await ReadFrameAsync(browserOut), """{"type":"unavailable"}""", "quvur uzilsa unavailable");
            Check.Eq(await ReadFrameAsync(browserOut), """{"type":"unavailable"}""", "qayta ulanib bo'lmasa yana unavailable");
            browserIn.Dispose();
            await run.WaitAsync(Wait);
            Check.True(true, "stdin yopilsa host chiqadi");
        }

        // Uzunlik chegarasi ikki tomonda.
        {
            var (browserIn, stdin) = await PairAsync();
            var (browserOut, stdout) = await PairAsync();
            var (service, pipe) = await PairAsync();
            var run = NativeHost.RunAsync(stdin, stdout, () => pipe, TimeSpan.FromMinutes(1));
            var huge = new byte[WebPipe.MaxLineBytes + 2];
            Array.Fill(huge, (byte)'x');
            var writing = service.WriteAsync(huge).AsTask();
            Check.Eq(await ReadFrameAsync(browserOut), """{"type":"unavailable"}""", "1 MiB dan uzun quvur qatori uzatilmaydi, ulanish tashlanadi");
            await browserIn.WriteAsync(BitConverter.GetBytes(WebPipe.MaxLineBytes + 1));
            await run.WaitAsync(Wait);
            Check.True(true, "1 MiB dan uzun kadr: host chiqadi");
            try { await writing.WaitAsync(Wait); }
            catch (IOException) { }
        }
    }

    // Wine/Windows: haqiqiy nomli quvur, DACL, jarayon tekshiruvi va reyestr (HKCU ostidagi sinov kaliti).
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        Registry64();
        await PipeAsync();
        await AncestryAsync();
    }

    [SupportedOSPlatform("windows")]
    private static void Registry64()
    {
        var prefix = $@"Software\NetSchoolCheck-{Guid.NewGuid():N}\";
        var dir = Directory.CreateTempSubdirectory("ns-reg-").FullName;
        try
        {
            var registry = new BrowserRegistry(RegistryHive.CurrentUser, prefix, sddl: null);
            var list = BrowserPlan.ChromePolicies + @"\URLBlocklist";
            registry.Write(list, "1", ".foreign.com");
            registry.Write(BrowserPlan.ChromePolicies, "IncognitoModeAvailability", 0u);
            Check.True(registry.Read(list, "1") is string s && s == ".foreign.com" && registry.Read(BrowserPlan.ChromePolicies, "IncognitoModeAvailability") is 0u,
                "REG_SZ va REG_DWORD o'qiladi");
            Check.True(registry.Read(list, "2") == null && registry.Read("yoq", "1") == null && registry.Names("yoq").Count == 0, "yo'q qiymat: null");
            var host = BrowserPlan.ChromeHosts + @"\" + BrowserPlan.HostName;
            registry.Write(host, "", "m.json");
            Check.True(registry.Read(host, "") is "m.json", "standart (nomsiz) qiymat");
            registry.Delete(host, "");
            registry.Delete("yoq", "1");
            Check.True(registry.Read(host, "") == null, "qiymat o'chiriladi");

            var journal = new BrowserJournal(registry, Path.Combine(dir, "browser-journal.json"));
            var policy = new BrowserPolicy(journal, Path.Combine(dir, "host.json"), Environment.ProcessPath!, () => { }, _ => [], new DeviceClock());
            var on = HelperPolicy.Parse(Encoding.UTF8.GetBytes(
                """{"baseline":{"revision":{"org":1,"site":0},"hash":"hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh","document":{"web":{"blocked":["bad.com"]},"browser":{"managed":true,"incognito":"disabled","devTools":"allowed"},"os":{}}},"lesson":null,"extensions":{"chrome":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","edge":null}}"""
                    .Replace(new string('h', 64), new string('1', 64), StringComparison.Ordinal)));
            policy.Apply(on, null);
            Check.True(registry.Names(list).Count == 2 && registry.Read(list, "2") is ".bad.com" && registry.Read(BrowserPlan.ChromePolicies, "IncognitoModeAvailability") is 1u,
                "haqiqiy reyestrda qo'llanadi, begona yozuv qoladi");
            Check.Eq(policy.Apply(on, null).Count, 0, "haqiqiy reyestr: takroriy qo'llash o'zgartirmaydi");
            journal.Restore();
            Check.True(registry.Names(list) is ["1"] && registry.Read(BrowserPlan.ChromePolicies, "IncognitoModeAvailability") is 0u &&
                registry.Read(host, "") == null, "qaytarish: faqat begona va avvalgi qiymatlar");

            // Kalit huquqlari: sinov foydalanuvchisiga to'liq huquq (HKLM SDDL'i egani o'zgartiradi).
            var sid = WindowsIdentity.GetCurrent().User!.Value;
            var secured = new BrowserRegistry(RegistryHive.CurrentUser, prefix, $"O:{sid}D:P(A;CI;KA;;;{sid})(A;CI;KR;;;AU)");
            if (PipeChecks.IsWine)
            {
                Console.WriteLine("SKIP reyestr DACL'i: Wine himoyalangan bayrog'ini saqlamaydi va ACE tartibini o'zgartiradi (Fizik Windows)");
                Check.Throws<IOException>(() => secured.Secure([BrowserPlan.ChromePolicies]), "qaytib o'qilgan huquq farq qilsa xato (applied emas)");
            }
            else
            {
                Check.True(secured.Secure([BrowserPlan.ChromePolicies, list]), "DACL qo'yiladi (o'zgardi)");
                Check.True(!secured.Secure([BrowserPlan.ChromePolicies, list]), "DACL joyida: qayta yozilmaydi");
            }
            Check.True(!secured.Secure([@"SOFTWARE\Yoq"]) && registry.Names(@"SOFTWARE\Yoq").Count == 0, "yo'q kalit yaratilmaydi");
            using var sd = ProcessSecurity.Descriptor(BrowserRegistry.PolicyKeySddl);
            Check.True(!sd.IsInvalid, "HKLM siyosat kaliti SDDL'i o'qiladi");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
            Registry.CurrentUser.DeleteSubKeyTree(prefix.TrimEnd('\\'), throwOnMissingSubKey: false);
        }
    }

    private sealed class Policy : IDisposable
    {
        public readonly string Dir = Directory.CreateTempSubdirectory("ns-web-").FullName;
        public readonly PolicySync Sync;

        public Policy() => Sync = new PolicySync(
            _ => Task.FromResult(Encoding.UTF8.GetBytes(
                """{"baseline":{"revision":{"org":1,"site":0},"hash":"1111111111111111111111111111111111111111111111111111111111111111","document":{"web":{"blocked":["bad.com"]}}},"lesson":null}""")),
            (_, _) => Task.CompletedTask, Path.Combine(Dir, "policy-baseline.json"), new DeviceClock());

        public void Dispose() => Directory.Delete(Dir, recursive: true);
    }

    private static readonly byte[] Applied = Encoding.UTF8.GetBytes(
        """{"type":"applied","browser":"chrome","extensionVersion":"1.0.0","baselineHash":"1111111111111111111111111111111111111111111111111111111111111111","lessonHash":null}""" + "\n");

    private static async Task<bool> Until(Func<bool> done)
    {
        for (var i = 0; i < 200 && !done(); i++) await Task.Delay(50);
        return done();
    }

    [SupportedOSPlatform("windows")]
    private static async Task<NamedPipeClientStream> ConnectAsync(uint session)
    {
        for (var i = 0; ; i++)
        {
            try { return NativeHost.Dial(session, Environment.ProcessId); }
            catch (IOException) when (i < 100) { await Task.Delay(100); }
        }
    }

    // Server uzganini kutadi: o'qish 0 yoki IOException.
    private static async Task<bool> Closed(Stream stream)
    {
        var buffer = new byte[4096];
        try
        {
            while (await stream.ReadAsync(buffer).AsTask().WaitAsync(Wait) > 0) { }
            return true;
        }
        catch (IOException) { return true; }
        catch (TimeoutException) { return false; }
    }

    private static async Task<string> LineAsync(Stream stream)
    {
        var buffer = new byte[64 * 1024];
        var read = await stream.ReadAsync(buffer).AsTask().WaitAsync(Wait);
        return Encoding.UTF8.GetString(buffer, 0, read);
    }

    [SupportedOSPlatform("windows")]
    private static async Task PipeAsync()
    {
        var sid = WindowsIdentity.GetCurrent().User!.Value;
        var session = (uint)Random.Shared.Next(10_000, 60_000);
        string? browser = "chrome";
        var log = new List<string>();
        using var policy = new Policy();
        await policy.Sync.OnHintAsync(new PolicyHint(new BaselineRevision(1, 0), null));
        using var sd = ProcessSecurity.Descriptor(WebPipeServer.Sddl(sid));
        Check.True(!sd.IsInvalid, "web quvuri SDDL'i o'qiladi");
        Check.Throws<ArgumentException>(() => WebPipeServer.Sddl("S-1-5-21-1)(A;;GA;;;WD"), "web quvuri SDDL'iga buzuq SID kiritilmaydi");

        // Nom oldindan egallangan (o'quvchi jarayoni): xizmat yiqilmaydi, egasi ketgach o'zi oladi.
        var squatter = PipeChecks.IsWine ? null : new NamedPipeServerStream(WebPipe.Name(session), PipeDirection.InOut, 4, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        using var server = new WebPipeServer((_, _) => browser, log.Add);
        server.Policy = policy.Sync;
        server.Move(new Session(session, sid));
        if (squatter == null)
            Console.WriteLine("SKIP egallangan web quvuri nomi: Wine FILE_FLAG_FIRST_PIPE_INSTANCE ni qo'llamaydi (Fizik Windows)");
        else
        {
            Check.True(await Until(() => log.Count > 0), "egallangan nom jurnalga yoziladi");
            squatter.Dispose();
        }

        // Jim va o'qimaydigan mijoz boshqasiga xalaqit bermaydi.
        var silent = await ConnectAsync(session);
        var client = await ConnectAsync(session);
        Check.True((await LineAsync(client)).StartsWith("""{"type":"policy","baseline":{""", StringComparison.Ordinal), "egasi ketgach quvur ochiladi va siyosat push qilinadi");
        Check.Eq(policy.Sync.WebFilter, WebFilterFact.RequiresSetup, "hisobotsiz web.filter requires_setup");
        await client.WriteAsync(Applied);
        Check.True(await Until(() => policy.Sync.WebFilter == WebFilterFact.Available), "kengaytma hisoboti qabul qilinadi");

        await client.WriteAsync("axlat\n"u8.ToArray());
        Check.True(await Closed(client), "noto'g'ri qator: faqat shu mijoz uziladi");
        client.Dispose();
        using (var next = await ConnectAsync(session))
            Check.True((await LineAsync(next)).Contains("\"policy\"", StringComparison.Ordinal), "keyingi mijoz xizmat oladi");

        // Brauzer ochmagan mijoz.
        browser = null;
        using (var stranger = await ConnectAsync(session))
            Check.True(await Closed(stranger), "brauzer ochmagan mijoz uziladi");
        browser = "chrome";

        Check.Throws<UnauthorizedAccessException>(() =>
        {
            for (var i = 0; i < 100; i++)
                try
                {
                    NativeHost.Dial(session, Environment.ProcessId + 4).Dispose();
                    return;
                }
                catch (IOException) { Thread.Sleep(100); }
        }, "native host boshqa PID'li serverga ulanmaydi");

        server.Move(null);
        Check.True(await Closed(silent), "sessiya yopilsa ulanishlar uziladi");
        silent.Dispose();
    }

    // Haqiqiy jarayonlar snapshot'i: Program Files'dagi "chrome.exe" ochgan shu exe qabul qilinadi, boshqasi ochgani yo'q.
    [SupportedOSPlatform("windows")]
    private static async Task AncestryAsync()
    {
        var session = (uint)System.Diagnostics.Process.GetCurrentProcess().SessionId;
        var self = Environment.ProcessPath!;
        Check.Eq(WebPipeServer.Identify((uint)Environment.ProcessId, session), null, "brauzer ochmagan jarayon tan olinmaydi");

        var fake = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NetSchoolCheck-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(fake);
        try
        {
            foreach (var file in Directory.GetFiles(AppContext.BaseDirectory)) File.Copy(file, Path.Combine(fake, Path.GetFileName(file)));
            var chrome = Path.Combine(fake, "chrome.exe");
            File.Copy(Path.Combine(fake, Path.GetFileName(self)), chrome);
            var result = Path.Combine(fake, "identify.txt");
            // "chrome.exe" --spawn: `self` ni ochadi, u o'zini aniqlaydi.
            using var parent = System.Diagnostics.Process.Start(chrome, ["--spawn", self, result]);
            await parent.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60));
            Check.Eq(File.ReadAllText(result), "chrome", "Program Files'dagi chrome.exe ochgan xizmat exe'si: chrome");
        }
        finally
        {
            try { Directory.Delete(fake, recursive: true); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }
}
