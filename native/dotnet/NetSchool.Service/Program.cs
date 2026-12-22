using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging.EventLog;
using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Service;

bool selfCheck = args is ["--self-check"];
bool studentService = args is ["--student-service"];
if (args.Length != 0 && !selfCheck && !studentService)
{
    Console.Error.WriteLine("Foydalanish: NetSchool.Service [--self-check | --student-service]");
    return 2;
}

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
        builder.Services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(5));
        // Faqat holat o'tishlari va xatolar (sir, kadr yoki matn yozilmaydi). Log chegarasi Task 16 da.
        builder.Logging.ClearProviders();
        builder.Logging.AddEventLog(new EventLogSettings { SourceName = ServiceName, LogName = "Application" });
        builder.Logging.SetMinimumLevel(LogLevel.Warning);

        var programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        var companion = Path.Combine(programData, "NetSchool", "companion");
        var state = Path.Combine(programData, "NetSchool", "service");
        var uiExe = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "NetSchool.Student.exe"));
        builder.Services.AddHostedService(sp =>
        {
            var log = sp.GetRequiredService<ILogger<StudentService>>();
            // Yozuv papkalari va saqlash muddati agent (profil) holatiga bog'liq emas va faqat eski stek yo'q bo'lganda (`StudentService`) ishga
            // tushadi. Papkalar tayyorlanmasa (masalan, ProgramData ishonchsiz) istisno `StudentService` da jurnalga yoziladi va agent yozuvsiz
            // ishlaydi: xizmat yiqilmaydi.
            RecordingSpool? spool = null;
            IDisposable? StartMaintenance()
            {
                try
                {
                    var paths = RecordingDirs.ResolveForService(message => log.LogWarning("{Message}", message));
                    spool = new RecordingSpool(paths.Spool, paths.Archive, paths.UploadTmp);
                    var users = Path.Combine(Environment.GetEnvironmentVariable("SystemDrive") is { Length: > 0 } drive ? drive + Path.DirectorySeparatorChar : @"C:\", "Users");
                    var maintenance = new RecordingMaintenance(spool, () => RecordingRetention.FindLegacy(users, RecordingDirs.DRoot), log: message => log.LogWarning("{Message}", message));
                    maintenance.Start();
                    return maintenance;
                }
                catch (Exception)
                {
                    spool = null;
                    throw;
                }
            }
            return new StudentService(new LegacyStack(), new SessionLauncher(uiExe), ui => CreateAgent(ui, companion, state, spool, log, (ui as PipeStudentUi)!.Enrollment), new DeviceClock(), log: log,
                startMaintenance: StartMaintenance);
        });
        using var host = builder.Build();
        // DACL va recovery'ni o'rnatuvchi yozadi (Task 18); xizmat faqat tekshiradi va yo'qligini jurnalga yozadi.
        var startupLog = host.Services.GetRequiredService<ILogger<StudentService>>();
        try
        {
            if (!ProcessSecurity.RecoveryConfigured(ServiceName))
                startupLog.LogWarning("NetSchoolStudent qulaganda qayta ishga tushmaydi: 1/1/5 s recovery o'rnatilmagan");
        }
        catch (Exception e) { startupLog.LogWarning("Xizmat recovery sozlamasi o'qilmadi: {Error}", e.Message); }
        await host.RunAsync();
        return 0;
    }

    // Profil (`companion`) faqat o'qiladi va faqat ishonchli katalogdan: o'quvchi soxta device.json/device.key qo'ya olmasin.
    // Holat fayllari (`outcomes.json`, `overlay.json`) xizmatning himoyalangan katalogida.
    // `report`: agent ishga tushmasa, sababi UI holat oynasi uchun (yo'q: ro'yxatdan o'tmagan, ishonchsiz/buzilgan: buzilgan).
    // Agent to'xtagach hub ham, miniatura oqimi ham yopiladi.
    private sealed class Owned(HubClient hub, ThumbnailUploader thumbnails, PipeStudentUi pipe) : IDisposable
    {
        public void Dispose()
        {
            // Quvur agentdan uzoq yashaydi: to'xtagan agentning controller'iga chaqiruv ketmasin.
            (pipe.ShowFailed, pipe.ShowResume, pipe.ViewerLost, pipe.ShowLog) = (null, null, null, null);
            thumbnails.Dispose();
            hub.Dispose();
        }
    }

    private static (Agent, IDisposable)? CreateAgent(IStudentUi ui, string companion, string state, RecordingSpool? spool, ILogger log, Action<EnrollmentIssue?> report)
    {
        DeviceProfile? profile;
        try
        {
            if (!Directory.Exists(companion))
            {
                report(EnrollmentIssue.NotEnrolled);
                return null;
            }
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
            if (DataDir.EnsureProtected(state) is { } aside) log.LogWarning("Ishonchsiz holat katalogi chetga olindi: {Dir}", aside);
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
        var overlay = new OverlayLease(clock, Path.Combine(state, "overlay.json"), _ => { });
        var processor = new CommandProcessor(hub, new OutcomeStore(Path.Combine(state, "outcomes.json")), overlay, ui, null, signer.HubTimeMs);
        var facts = new PlatformFacts(PlatformKind.Windows, RuntimeInformation.OSArchitecture == Architecture.Arm64 ? "arm64" : "x64");
        // Miniatura: xizmat imzolaydi va hubga yuboradi, UI faqat ekranni oladi (quvur orqali).
        var pipe = (PipeStudentUi)ui;
        var thumbnails = new ThumbnailUploader(ThumbnailSockets.ForHub(hub), new ThumbnailSource(pipe), new ThumbnailOptions { Log = message => log.LogWarning("{Message}", message) });
        // O'qituvchi ekrani va o'quvchi taqdimoti: ruxsatni xizmat oladi va UI ga beradi; UI hubga ulanmaydi. Bloklangan ekranda oyna ochilmaydi.
        var show = new ShowController(new HubShowApi(hub), pipe, profile.HubOrigin, () => overlay.View.Locked, () => clock.MonotonicMs, signer.HubOffsetCeilingMs);
        (pipe.ShowFailed, pipe.ViewerLost, pipe.ShowLog) = (show.ViewerFailed, show.ViewerGone, message => log.LogWarning("{Message}", message));
        pipe.ShowResume = id => _ = show.ResumeAsync(id, CancellationToken.None);
        // Ekran yozuvi: UI belgini chizib ekranni oladi va MP4 bo'laklarini quvurga beradi, xizmat spool'ga yozadi va hubga yuklaydi
        // (faqat hubning `recordingLease` ruxsati bilan). Bo'laklar spool fayllaridan boshqa hech qayerga (jurnal, JSON holat) yozilmaydi.
        Recorder? recorder = null;
        SpoolUploader? uploads = null;
        if (spool != null)
        {
            pipe.Spool = spool;
            pipe.RecordingLog = message => log.LogWarning("{Message}", message);
            recorder = new Recorder(new UiRecordingSink(pipe), clock);
            uploads = new SpoolUploader(spool, new HubRecordingUploader(hub), RecordingLimits.SpoolMaxBytes, new SpoolUploaderOptions { Log = message => log.LogWarning("{Message}", message) });
        }
        return (new Agent(new AgentDeps(hub, processor, overlay, ui, _ => Task.FromResult(facts)) { Clock = clock, Thumbnails = thumbnails, Recorder = recorder, RecordingUpload = uploads, HubTime = signer.HubTimeMs, Show = show }), new Owned(hub, thumbnails, pipe));
    }
}
