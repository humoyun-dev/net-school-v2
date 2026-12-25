using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging.EventLog;
using Microsoft.Win32;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

bool selfCheck = args is ["--self-check"];
bool studentService = args is ["--student-service"];
bool guard = args is ["--guard"];
bool appLockerRestore = args is ["applocker-restore"];
bool browserRestore = args is ["browser-restore"];
// Native messaging host: Chrome/Edge shu exe'ni o'quvchi huquqi bilan ochadi; bu rejim faqat web quvuriga uzatadi.
if (NativeHost.IsInvocation(args)) return await NativeHost.HostAsync(args[0]);
// Topilgan hub manzili (xizmat, helper va o'rnatuvchi uchun bitta).
HubLocator.StateFile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "service", "hub-address");
// Ro'yxatdan o'tish, bir qadamli o'rnatish (Setup.exe chaqiradi) va o'chirishda cheklovlarni qaytarish (MSI chaqiradi).
if (args is ["enroll", .. var enrollArguments]) return await MachineCommands.EnrollAsync(enrollArguments);
if (args is ["setup", .. var setupArguments]) return await MachineCommands.SetupAsync(setupArguments);
if (args is ["uninstall"]) return await MachineCommands.UninstallAsync();
if (args.Length != 0 && !selfCheck && !studentService && !guard && !appLockerRestore && !browserRestore)
{
    Console.Error.WriteLine("Foydalanish: NetSchool.Service [--self-check | --student-service | --guard | applocker-restore | browser-restore | enroll ... | setup ... | uninstall]");
    return 2;
}
// Klaviatura guard'i: xizmat SYSTEM tokeni bilan o'quvchi sessiyasida ochadi (LocalSystem'ni `GuardHost` tekshiradi).
if (guard) return await GuardHost.RunAsync();
// AppLocker qoidalarini qaytarish (o'chirish vazifasi yoki qo'lda).
if (appLockerRestore) return AppLockerRestore.Run();
// Brauzer siyosatini qaytarish (o'chirish vazifasi yoki qo'lda).
if (browserRestore) return BrowserRestore.Run();

// Talaba xizmati faqat SCM orqali va LocalSystem hisobida (Session 0, qurilmaning yagona imzolovchisi).
if (studentService)
{
    if (!WindowsServiceHelpers.IsWindowsService())
    {
        Console.Error.WriteLine("Talaba xizmatini Windows SCM ishga tushirishi kerak.");
        return 1;
    }
    using (var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query))
        if (identity.User?.IsWellKnown(WellKnownSidType.LocalSystemSid) != true)
        {
            Console.Error.WriteLine("Talaba xizmati LocalSystem hisobini talab qiladi.");
            return 1;
        }
    return await StudentHost.RunAsync();
}

// B03 o'lchagichi: argumentsiz (SCM ostida LocalService) yoki `--self-check`.
if (WindowsServiceHelpers.IsWindowsService())
{
    using var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query);
    if (identity.User?.IsWellKnown(WellKnownSidType.LocalServiceSid) != true)
    {
        Console.Error.WriteLine("B03 o'lchov xizmati LocalService hisobini talab qiladi.");
        return 1;
    }
}

var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings
{
    DisableDefaults = true,
    ContentRootPath = AppContext.BaseDirectory
});
builder.Services.AddWindowsService(options => options.ServiceName = "NetSchoolB03Idle");
builder.Logging.ClearProviders();
builder.Services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(3));

var ready = selfCheck ? new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) : null;
var worker = new IdleWorker(ready);
builder.Services.AddHostedService(_ => worker);
using var host = builder.Build();

if (ready == null)
{
    await host.StartAsync();
    await host.WaitForShutdownAsync();
    return 0;
}

using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
try
{
    await host.StartAsync(deadline.Token);
    try { await ready.Task.WaitAsync(deadline.Token); }
    finally { await host.StopAsync(deadline.Token); }
    if (worker.ExecuteTask is not { IsCompleted: true, IsFaulted: false } || !worker.HasValidWindow()) return 1;
    Console.WriteLine("B03: mahalliy holat yangilandi va xizmat to'xtadi.");
    return 0;
}
catch (OperationCanceledException) when (deadline.IsCancellationRequested)
{
    Console.Error.WriteLine("B03 tekshiruv muddati tugadi.");
    return 1;
}

internal static class StudentHost
{
    public const string ServiceName = "NetSchoolStudent";

    public static async Task<int> RunAsync()
    {
        var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings
        {
            DisableDefaults = true,
            ContentRootPath = AppContext.BaseDirectory
        });
        builder.Services.AddWindowsService(options => options.ServiceName = ServiceName);
        builder.Services.AddSingleton<IHostLifetime, SessionAwareLifetime>();
        // To'xtashda Ctrl+Alt+Del qaytariladi (PowerShell ko'pi bilan 30 s); SCM'ga kutish vaqti `SessionAwareLifetime` dan aytiladi.
        builder.Services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(40));
        // Faqat holat o'tishlari va xatolar (sir, kadr yoki matn yozilmaydi). Siyosat, dastur va hisob agentlari `Limited` ortida.
        builder.Logging.ClearProviders();
        builder.Logging.AddEventLog(new EventLogSettings { SourceName = ServiceName, LogName = "Application" });
        builder.Logging.SetMinimumLevel(LogLevel.Warning);

        var programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        var companion = Path.Combine(programData, "NetSchool", "companion");
        var state = Path.Combine(programData, "NetSchool", "service");
        var uiExe = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "NetSchool.Student.exe"));
        // MSI katalogi (UI, tomosha va media shu yerda, xizmat `Service` ichida): process guard uni ham "NetSchool" deb biladi.
        var installDir = Path.GetDirectoryName(uiExe)!;
        builder.Services.AddHostedService(sp =>
        {
            var log = sp.GetRequiredService<ILogger<StudentService>>();
            HubLocator.Log = message => log.LogWarning("{Message}", message);
            // Maktab oboi rasmi: SYSTEM yozadi, o'quvchi (UI) faqat o'qiydi.
            var wallpaper = Path.Combine(programData, "NetSchool", "wallpaper");
            var device = new DeviceHub(wallpaper);
            var update = CreateUpdate(programData, log, () => device.Agent?.Online == true);
            // Yozuv papkalari va saqlash muddati agent (profil) holatiga bog'liq emas va faqat eski stek yo'q bo'lganda (`StudentService`) ishga
            // tushadi. Papkalar tayyorlanmasa (masalan, ProgramData ishonchsiz) istisno `StudentService` da jurnalga yoziladi va agent yozuvsiz
            // ishlaydi: xizmat yiqilmaydi.
            // Spool keyinroq tayyor bo'lsa ham yozuv yoqiladi: agent yozuvchisi har doim bor, spool o'ram orqali olinadi.
            // Eski Companion papkalariga SYSTEM tegmaydi (o'quvchi sessiyasidagi UI ularni o'z huquqi bilan tozalaydi).
            var spools = new SpoolHolder();
            IDisposable? StartMaintenance()
            {
                SecureRoot(programData, log);
                var paths = RecordingDirs.ResolveForService(message => log.LogWarning("{Message}", message));
                var spool = new RecordingSpool(paths.Spool, paths.Archive, paths.UploadTmp, paths.Verify);
                // Tekshiruv yiqilsa spool ajratiladi (yozuv boshlanmaydi), tiklansa qayta ulanadi.
                var attachment = new SpoolAttachment(spools, spool);
                var maintenance = new RecordingMaintenance(spool, RecordingRetention.Clock(() => device.Signer?.KnownHubTimeMs(), () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()), log: message => log.LogWarning("{Message}", message), trust: attachment.Trust, leftovers: paths.Leftovers);
                maintenance.Start();
                // Avval ulanish yopiladi (ishlab turgan o'tish keyinroq qayta ulay olmaydi), so'ng tozalagich to'xtatiladi.
                return new Cleanup(() =>
                {
                    attachment.Dispose();
                    maintenance.Dispose();
                });
            }
            var launcher = new SessionLauncher(uiExe);
            var legacy = new CutoverHost("NetSchoolHelper", Path.Combine(programData, "NetSchool"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NetSchool"), new DeviceClock(),
                message => log.LogWarning("{Message}", message));
            var host = new SetupSystem(ServiceName, Path.Combine(programData, "NetSchool"));
            var mesh = new MeshRepair(new MeshWatch(), host, () => host.MeshStateFile, () => device.Client, new DeviceClock(), Limited(log));
            var helper = CreateHelper(Path.Combine(programData, "NetSchool", "helper"), installDir, launcher, update, mesh, () => Cutover.LegacyMarker(legacy), log);
            var cutover = new Cutover(legacy, new DeviceClock(), message => log.LogWarning("{Message}", message));
            var web = new WebPipeServer(WebPipeServer.Identify, message => log.LogWarning("{Message}", message));
            var images = new WallpaperImages(device.DownloadAsync, wallpaper, new DeviceClock(), message => log.LogWarning("{Message}", message));
            return new StudentService(new LegacyStack(), launcher, ui => CreateAgent(ui, companion, state, spools, helper, device, web, log, (ui as PipeStudentUi)!.Enrollment), new DeviceClock(), log: log,
                startMaintenance: StartMaintenance, helper: helper, images: images, web: web, cutover: cutover);
        });
        using var host = builder.Build();
        var startupLog = host.Services.GetRequiredService<ILogger<StudentService>>();
        // O'rnatish manbasi SCM'ga "ishga tushdi" deyilishidan OLDIN ochiladi (msiexec hali kutib turibdi, fayl joyida), nusxa
        // esa keyin fonda: katta faylni nusxalash SCM'ning 30 s ida o'rnatishni yiqitmasin. Faqat administrator yoza
        // oladigan fayl olinadi: u keyin SYSTEM nomidan o'rnatiladi.
        FileStream? source = null;
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\NetSchool\StudentInstaller");
            if (key?.GetValue("Package") is string package && File.Exists(package) && (source = DataDir.OpenTrustedSource(package)) == null)
                startupLog.LogWarning("O'rnatish manbasi tizim diskidagi faqat administrator yozadigan fayl emas, saqlanmadi (keyingi yangilanish qaytish nuqtasisiz): {Package}", package);
        }
        catch (Exception e) { startupLog.LogWarning("O'rnatish manbasi ochilmadi: {Error}", e.Message); }
        // DACL'ni o'rnatuvchi yozadi. Recovery'ni MSI yoza olmaydi, shuning uchun xizmat yo'q bo'lsa o'zi qo'yadi: faqat
        // Running bo'lgach va fonda, START_PENDING da SCM qulfida kutib qolib o'rnatishni yiqitmasin.
        _ = await ProcessSecurity.AfterStartAsync(() => host.StartAsync(), () => ProcessSecurity.EnsureRecovery(
            () => ProcessSecurity.RecoveryConfigured(ServiceName), () => ProcessSecurity.WriteRecovery(ServiceName),
            message => startupLog.LogWarning("{Message}", message)));
        var root = Path.Combine(programData, "NetSchool");
        var keep = KeepSourceAsync();
        await host.WaitForShutdownAsync();
        await keep;
        return 0;

        async Task KeepSourceAsync()
        {
            try
            {
                await InstallSource.KeepAsync(source, () => Directory.Exists(root) && !DataDir.IsTrusted(root), RootSecured.Task, TimeSpan.FromMinutes(2),
                    stream => CreateUpdate(programData, startupLog).Keep(stream), message => startupLog.LogWarning("{Message}", message),
                    host.Services.GetRequiredService<IHostApplicationLifetime>().ApplicationStopping);
            }
            catch (Exception e) { startupLog.LogWarning("O'rnatish paketi saqlanmadi (keyingi yangilanish qaytish nuqtasisiz): {Error}", e.Message); }
        }
    }

    // `SecureRoot` muvaffaqiyatli o'tdi (faqat eski stek yo'qligi ma'lum yo'llarda).
    private static readonly TaskCompletionSource RootSecured = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // Har agentga alohida chegara (Go `logLimiter`): bir xil ogohlantirish 10 daqiqada bir marta.
    private static Action<string> Limited(ILogger log) =>
        new LogLimiter(() => Environment.TickCount64).Wrap(message => log.LogWarning("{Message}", message));

    // Yangilanish holati `%ProgramData%\NetSchool\service\update` da (faqat SYSTEM/Administrators; drayver ham shu yerdan).
    private static SelfUpdate CreateUpdate(string programData, ILogger log, Func<bool>? deviceOnline = null)
    {
        var service = Path.Combine(programData, "NetSchool", "service");
        var directory = Path.Combine(service, "update");
        return UpdateHost.Create(typeof(StudentHost).Assembly, directory, new DeviceClock(), () =>
        {
            foreach (var dir in new[] { service, directory, Path.Combine(directory, "msi") })
                if (DataDir.EnsureProtected(dir) is { } aside) log.LogWarning("Ishonchsiz yangilanish katalogi chetga olindi: {Dir}", aside);
        }, message => log.LogWarning("{Message}", message), deviceOnline);
    }

    // Go `DirGate`: katalog himoyalanib tekshirilmaguncha undagi kalit, lock.json va jurnalga ishonilmaydi.
    private static Func<bool> HelperDir(string directory, ILogger log)
    {
        var clock = new DeviceClock();
        var trusted = false;
        var nextCheck = 0L;
        return () =>
        {
            if (trusted || clock.UptimeMs < nextCheck) return trusted;
            nextCheck = clock.UptimeMs + 60_000;
            try
            {
                if (DataDir.EnsureProtected(directory) is { } aside) log.LogWarning("Ishonchsiz helper katalogi chetga olindi: {Dir}", aside);
                trusted = DataDir.IsTrusted(directory);
            }
            catch (Exception e) { log.LogWarning("Helper katalogi tayyorlanmadi: {Error}", e.Message); }
            return trusted;
        };
    }

    // Kuchli bloklash (Go helper o'rnida): holat `%ProgramData%\NetSchool\helper` da, guard shu exe'ning `--guard` rejimi.
    private static HelperHost CreateHelper(string directory, string installDir, SessionLauncher launcher, SelfUpdate update, IMeshService mesh, Func<string?> legacy, ILogger log)
    {
        var clock = new DeviceClock();
        Action<string> warn = message => log.LogWarning("{Message}", message);
        var dirReady = HelperDir(directory, log);
        var bootId = RegistryPolicy.BootId(clock.UptimeMs, clock.WallMs);
        var version = BuildVersion.Of(typeof(StudentHost).Assembly);
        var registry = new RegistryPolicy();
        var policy = new PolicyJournal(registry, Path.Combine(directory, "policy-journal.json"));
        var browser = BrowserRestore.Journal(directory);
        var manifest = NativeHost.ManifestPath;
        void PrepareManifestDir()
        {
            if (DataDir.EnsureProtected(Path.GetDirectoryName(manifest)!, DataDir.ReadableDir) is { } aside) warn($"Ishonchsiz manifest katalogi chetga olindi: {aside}");
        }
        var hub = new HelperHub(directory, dirReady, clock);
        var lockFile = new LockFile(Path.Combine(directory, "lock.json"));
        var filter = KeyboardFilter.Windows();
        CadGuard Cad() => new(filter, Path.Combine(directory, "cad-journal.json"));
        var self = (uint)Environment.ProcessId;
        var allow = ProcDecision.DefaultAllow(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.Windows), installDir, self);
        var processes = new ToolhelpProcesses();
        var shell = new ExplorerShell(launcher);
        // Dasturlar (P2g) va hisoblar (P2h): har yoqilishda yangi agent, ya'ni jurnallar (Go formatida, shu katalogda) Go
        // helper'dan egalik olinganda qayta o'qiladi.
        var packages = Path.Combine(directory, "packages");
        string Packages()
        {
            // Yuklanmalar faqat SYSTEM/Administrators: tekshirilgan paketni o'quvchi almashtira olmaydi.
            if (DataDir.EnsureProtected(packages) is { } aside) warn($"Ishonchsiz paket katalogi chetga olindi: {aside}");
            return packages;
        }
        var accountSystem = new LocalAccounts();
        var (softwareLog, accountsLog, osLog, appsLog) = (Limited(log), Limited(log), Limited(log), Limited(log));
        // OS cheklovlari (Go `osrules` o'rnida): har yoqilishda yangi holat, jurnallar Go formatida shu katalogda.
        OsPolicyAgent Os()
        {
            var stop = new CancellationTokenSource();
            var block = new AsyncAppBlock(new AppBlock(new AppLockerBridge(directory, stop.Token), Path.Combine(directory, "applocker-journal.json"),
                Path.Combine(directory, "appx-snapshot.json"), clock, osLog), clock);
            var engine = new OsEngine(block, new WallpaperLock(registry, directory), Path.Combine(directory, "os-state.json"), osLog);
            return new OsPolicyAgent(hub, engine, StandardUserCheck.Read, Path.Combine(directory, "baseline.json"), clock, osLog, block, stop,
                new BrowserPolicy(browser, manifest, Environment.ProcessPath!, PrepareManifestDir, WebPipeServer.Unmanaged, clock, osLog));
        }
        return new HelperHost(policy, Cad,
            guard => new HelperLoop(hub, new LockLease(clock, () => bootId, lockFile), policy, guard,
                new ProcScanner(processes, allow, self, TimeSpan.FromMilliseconds(250)), shell, Cad(), clock, version, dirReady, warn, Os(),
                new SoftwareAgent(hub, new MsiInstaller(packages), Packages, Path.Combine(directory, "software-journal.json"), softwareLog, update),
                new AccountAgent(hub, accountSystem, Path.Combine(directory, "accounts-journal.json"), accountsLog),
                mesh, () => KeepAwake.Hold("NetSchool: sinf kompyuteri uxlamaydi"), legacy,
                new AppsAgent(hub, new InstalledApps(directory), InstalledApps.ProgramFiles, InstalledApps.Skip, appsLog)),
            dirReady, new ImpersonatedPeer(), () => GuardPipe.CreateServer(),
            session => launcher.StartSystem(Environment.ProcessPath!, session, "--guard"), clock, warn, browser.Forget);
    }

    // Profil (`companion`) faqat o'qiladi va faqat ishonchli katalogdan: o'quvchi soxta device.json/device.key qo'ya olmasin.
    // Holat fayllari (`outcomes.json`, `overlay.json`) xizmatning himoyalangan katalogida.
    // `report`: agent ishga tushmasa, sababi UI holat oynasi uchun (yo'q: ro'yxatdan o'tmagan, ishonchsiz/buzilgan: buzilgan).
    // Agent to'xtagach hub ham, miniatura oqimi ham yopiladi.
    private sealed class Owned(DeviceHub device, WebPipeServer web, HubClient hub, ThumbnailUploader thumbnails, SystemNetworkSignal network, PipeStudentUi pipe) : IDisposable
    {
        public void Dispose()
        {
            // Quvur agentdan uzoq yashaydi: to'xtagan agentning controller'iga chaqiruv ketmasin.
            (pipe.ShowFailed, pipe.ShowResume, pipe.ViewerLost, pipe.ShowLog) = (null, null, null, null);
            web.Policy = null;
            (device.Client, device.Agent, device.Signer) = (null, null, null);
            network.Dispose();
            thumbnails.Dispose();
            hub.Dispose();
        }
    }

    // MSI yo'lida (`setup`siz) o'quvchi oldindan yaratgan `%ProgramData%\NetSchool` xizmatni abadiy to'xtatib qo'ymasin.
    // Faqat "eski stek yo'q" javobidan keyin yuradigan yo'llardan: eski o'rnatishning profili chetga olinmaydi.
    private static void SecureRoot(string programData, ILogger log)
    {
        try
        {
            if (DataDir.EnsureRoot(Path.Combine(programData, "NetSchool")) is { } aside) log.LogWarning("Ishonchsiz NetSchool katalogi chetga olindi: {Dir}", aside);
            RootSecured.TrySetResult();
        }
        catch (Exception e) { log.LogWarning("NetSchool katalogi himoyalanmadi: {Error}", e.Message); }
    }

    private static (Agent, IDisposable)? CreateAgent(IStudentUi ui, string companion, string state, SpoolHolder spools, HelperHost helper, DeviceHub device, WebPipeServer web, ILogger log, Action<EnrollmentIssue?> report)
    {
        SecureRoot(Path.GetDirectoryName(Path.GetDirectoryName(companion))!, log);
        DeviceProfile? profile;
        try
        {
            if (!Directory.Exists(companion))
            {
                report(EnrollmentIssue.NotEnrolled);
                return null;
            }
            // Eski Go/Electron profili o'quvchiga o'qiladigan bo'lishi mumkin: kalit ishlatilishidan oldin yopiladi.
            DataDir.TightenInPlace(companion);
            if (!DataDir.IsTrusted(companion))
            {
                log.LogWarning("Profil katalogi ishonchsiz: {Dir}", companion);
                report(EnrollmentIssue.Broken);
                return null;
            }
            profile = DeviceProfile.Load(companion);
            if (profile == null)
            {
                report(EnrollmentIssue.NotEnrolled);
                return null;
            }
            // `files` (yuklab olish) va `submissions` (topshiriq navbati) ham faqat SYSTEM/Administrators.
            foreach (var dir in new[] { state, Path.Combine(state, "files"), Path.Combine(state, "submissions") })
                if (DataDir.EnsureProtected(dir) is { } aside) log.LogWarning("Ishonchsiz holat katalogi chetga olindi: {Dir}", aside);
        }
        catch (Exception e)
        {
            log.LogWarning("Agent ishga tushmadi: {Error}", e.Message);
            report(EnrollmentIssue.Broken);
            return null;
        }
        report(null);
        var clock = new DeviceClock();
        var signer = new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs);
        var hub = new HubClient(profile.HubOrigin, profile.CaPem, signer);
        (device.Client, device.Signer) = (hub, signer);
        var overlay = new OverlayLease(clock, Path.Combine(state, "overlay.json"), _ => { }, message => log.LogWarning("{Message}", message));
        // Fayllar: xizmat yuklab tekshiradi, UI saqlaydi. Topshiriqlar: UI baytlarni beradi, xizmat navbatga yozib hubga yuklaydi.
        var pipe = (PipeStudentUi)ui;
        var files = new LessonFiles(hub, Path.Combine(state, "files"), pipe);
        var submissions = new SubmissionQueue(hub, Path.Combine(state, "submissions"), pipe.Report, new SubmissionQueueOptions { Log = message => log.LogWarning("{Message}", message) });
        pipe.Submissions = submissions;
        var processor = new CommandProcessor(hub, new OutcomeStore(Path.Combine(state, "outcomes.json")), overlay, ui, files, signer.HubTimeMs);
        var facts = new PlatformFacts(PlatformKind.Windows, RuntimeInformation.OSArchitecture == Architecture.Arm64 ? "arm64" : "x64");
        // Miniatura: xizmat imzolaydi va hubga yuboradi, UI faqat ekranni oladi (quvur orqali).
        var thumbnails = new ThumbnailUploader(ThumbnailSockets.ForHub(hub), new ThumbnailSource(pipe), new ThumbnailOptions { Log = message => log.LogWarning("{Message}", message) });
        // O'qituvchi ekrani va o'quvchi taqdimoti: ruxsatni xizmat oladi va UI ga beradi; UI hubga ulanmaydi. Bloklangan ekranda oyna ochilmaydi.
        var show = new ShowController(new HubShowApi(hub), pipe, profile.HubOrigin, () => overlay.View.Locked, () => clock.MonotonicMs, signer.HubOffsetCeilingMs, () => hub.Locator.Address);
        (pipe.ShowFailed, pipe.ViewerLost, pipe.ShowLog) = (show.ViewerFailed, show.ViewerGone, message => log.LogWarning("{Message}", message));
        pipe.ShowResume = id => _ = show.ResumeAsync(id, CancellationToken.None);
        // Ekran yozuvi: UI belgini chizib ekranni oladi va MP4 bo'laklarini quvurga beradi, xizmat spool'ga yozadi va hubga yuklaydi
        // (faqat hubning `recordingLease` ruxsati bilan; yoqilgan imtihon hub uzilganda ham davom etadi: `exam-<qurilma>.json`, boshqa hubga o'tgan kompyuterda eskisi yaroqsiz). Bo'laklar spool fayllaridan boshqa hech qayerga (jurnal, JSON holat) yozilmaydi.
        pipe.SpoolSource = () => spools.Current;
        pipe.RecordingLog = message => log.LogWarning("{Message}", message);
        var recorder = new Recorder(new UiRecordingSink(pipe), clock);
        var uploads = new SpoolUploader(spools, new HubRecordingUploader(hub),
            () => spools.Current is { } s ? RecordingRetention.SpoolLimit(s) : long.MaxValue,
            new SpoolUploaderOptions { Log = message => log.LogWarning("{Message}", message) });
        // Kabel qaytdi / manzil o'zgardi: uzilgan sikllar backoff'ni kutmay qayta uriniladi (D05).
        var network = new SystemNetworkSignal();
        // Veb siyosati (qurilma kaliti): kengaytma quvuri shu nusxadan oladi va unga hisobot beradi.
        var sync = web.Policy = PolicySync.ForHub(hub, Path.Combine(state, "policy-baseline.json"), clock, message => log.LogWarning("{Message}", message));
        var agent = device.Agent = new Agent(new AgentDeps(hub, processor, overlay, ui, _ => Task.FromResult(facts with { HardLock = helper.HardLock })) { Clock = clock, Enforcement = () => helper.Enforcement, Thumbnails = thumbnails, Recorder = recorder, RecordingUpload = uploads, Submissions = submissions, Network = network, HubTime = signer.HubTimeMs, Policy = sync, Show = show, ExamFile = Path.Combine(state, $"exam-{profile.DeviceId}.json") });
        pipe.UiConnected = agent.ResumeRecording;
        return (agent, new Owned(device, web, hub, thumbnails, network, pipe));
    }
}

// Oboi rasmini yuklaydigan joriy qurilma mijozi: hub bu yo'lda faqat qurilma imzosini qabul qiladi (helper kaliti emas).
internal sealed class DeviceHub(string wallpaperDirectory)
{
    public volatile HubClient? Client;
    // Yangilanish (`SelfUpdate`) shu agentning heartbeat'i o'tayotganini so'raydi.
    public volatile Agent? Agent;
    // Yozuv muddati (`RecordingRetention.Clock`) hub vaqtini shundan oladi.
    public volatile RequestSigner? Signer;

    public async Task DownloadAsync(string path, string tempFile, long size, CancellationToken ct)
    {
        var hub = Client ?? throw new InvalidOperationException("qurilma profili yo'q");
        DataDir.EnsureProtected(wallpaperDirectory, DataDir.ReadableDir);
        await hub.DownloadAsync(path, tempFile, size, ct);
    }
}

// `browser-restore`: brauzer siyosatini jurnal bo'yicha qaytaradi va jurnalni o'chiradi (boshqa mahsulot yozuvlariga
// tegilmaydi). Go helper qaydi bor bo'lsa siyosat uniki.
internal static class BrowserRestore
{
    public static BrowserJournal Journal(string directory) => OperatingSystem.IsWindows()
        ? new(new BrowserRegistry(), Path.Combine(directory, "browser-journal.json"))
        : throw new PlatformNotSupportedException();

    public static int Run()
    {
        if (!OperatingSystem.IsWindows()) return 1;
        if (!ProcessSecurity.IsAdministrator())
        {
            Console.Error.WriteLine("browser-restore administrator huquqini talab qiladi.");
            return 1;
        }
        if (new LegacyStack().HelperRegistered() != false)
        {
            Console.Error.WriteLine("browser-restore: NetSchoolHelper qayd etilgan (yoki tekshirilmadi): brauzer siyosati uniki.");
            return 1;
        }
        try
        {
            var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "helper");
            BrowserRegistry.Restore(DataDir.EnsureProtected(directory), Journal(directory));
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"browser-restore: {e.Message}");
            return 1;
        }
        Console.WriteLine("browser-restore: brauzer siyosati qaytarildi. Ishlayotgan xizmat uni bir daqiqada qayta qo'llaydi: avval `sc stop NetSchoolStudent`.");
        return 0;
    }
}

// `applocker-restore`: AppLocker qoidalarini jurnal bo'yicha (jurnalsiz — bizning ParentID ostidagi yozuvlarni) qaytaradi.
// MDM bridge faqat SYSTEM'ga ishlaydi. Go helper qaydi bor bo'lsa hech narsaga tegilmaydi: jurnal uniki.
internal static class AppLockerRestore
{
    public static int Run()
    {
        if (!OperatingSystem.IsWindows()) return 1;
        using (var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query))
            if (identity.User?.IsWellKnown(WellKnownSidType.LocalSystemSid) != true)
            {
                Console.Error.WriteLine("applocker-restore LocalSystem hisobini talab qiladi.");
                return 1;
            }
        if (new LegacyStack().HelperRegistered() != false)
        {
            Console.Error.WriteLine("applocker-restore: NetSchoolHelper qayd etilgan (yoki tekshirilmadi): `netschool-helper applocker-restore` ishlatilsin.");
            return 1;
        }
        var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool", "helper");
        try
        {
            DataDir.EnsureProtected(directory);
            new AppBlock(new AppLockerBridge(directory, default), Path.Combine(directory, "applocker-journal.json"),
                Path.Combine(directory, "appx-snapshot.json"), new DeviceClock(), Console.Error.WriteLine).RestoreAll();
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"applocker-restore: {e.Message}");
            return 1;
        }
        Console.WriteLine("applocker-restore: AppLocker qoidalari qaytarildi. Ishlayotgan xizmat ularni 5 daqiqada qayta qo'llaydi: avval `sc stop NetSchoolStudent`.");
        return 0;
    }
}

// `enroll`, `setup`, `uninstall`. Ro'yxatdan o'tish tokeni faqat muhit o'zgaruvchisi yoki stdin orqali keladi.
internal static class MachineCommands
{
    private const string Legacy = "bu kompyuterda eski NetSchool (Go helper yoki Electron Companion) bor yoki buni aniqlab bo'lmadi: uning kataloglariga tegilmaydi";

    private static string Root => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NetSchool");

    // Muhitdagi token o'qilib darhol olib tashlanadi: certutil, sc va MeshAgent jarayonlariga o'tmaydi.
    private static string? TakeToken()
    {
        var token = Environment.GetEnvironmentVariable("NETSCHOOL_ENROLL_TOKEN");
        Environment.SetEnvironmentVariable("NETSCHOOL_ENROLL_TOKEN", null);
        return token;
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    private static EnrollmentStore Store() => new(Path.Combine(Root, "companion"), Path.Combine(Root, "helper"), path =>
    {
        if (DataDir.EnsureProtected(path) is { } aside) Console.Error.WriteLine($"ogohlantirish: ishonchsiz katalog chetga olindi: {aside}");
    });

    private static string? MachineGuid()
    {
        if (!OperatingSystem.IsWindows()) return null;
        try
        {
            using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            using var key = machine.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography");
            return key?.GetValue("MachineGuid") as string;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException) { return null; }
    }

    public static async Task<int> EnrollAsync(string[] args)
    {
        if (!OperatingSystem.IsWindows()) return 2;
        var token = TakeToken();
        Console.OutputEncoding = Encoding.UTF8;
        if (new LegacyStack().Present() != false)
        {
            Console.Error.WriteLine(Legacy);
            return 2;
        }
        // Profil o'qilishidan va claim'dan oldin: oldindan yaratilgan ishonchsiz ildiz chetga olinadi.
        try { new SetupSystem(StudentHost.ServiceName, Root).SecureDataRoot(); }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"cannot write the machine directory; run as an administrator: {e.Message}");
            return 2;
        }
        return await EnrollCli.RunAsync(args, token, Console.In.ReadLine, MachineGuid, Store(), Console.WriteLine, Console.Error.WriteLine);
    }

    public static async Task<int> SetupAsync(string[] args)
    {
        if (!OperatingSystem.IsWindows()) return 2;
        var token = TakeToken();
        Console.OutputEncoding = Encoding.UTF8;
        if (SetupArgs.Parse(args, out var stdin) is not { } parsed)
        {
            Console.Error.WriteLine(SetupArgs.Usage);
            return 2;
        }
        if (stdin) token = Console.In.ReadLine();
        try
        {
            return await Setup.RunAsync(parsed, token?.Trim(), new SetupSystem(StudentHost.ServiceName, Root), Store(), MachineGuid(),
                Console.WriteLine, Console.Error.WriteLine);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"setup: {e.Message}");
            return 6;
        }
    }

    public static async Task<int> UninstallAsync()
    {
        if (!OperatingSystem.IsWindows()) return 1;
        Console.OutputEncoding = Encoding.UTF8;
        return await Uninstall.RunAsync(new UninstallHost(StudentHost.ServiceName, Path.Combine(Root, "helper")));
    }
}

internal sealed class Cleanup(Action action) : IDisposable
{
    public void Dispose() => action();
}
