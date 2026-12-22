using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using NetSchool.Device;
using NetSchool.Device.Ipc;

namespace NetSchool.Service;

// Xizmat va o'quvchi sessiyasi orasidagi Windows chegarasi (sinovda soxta).
internal interface ISessionHost
{
    Session? Active();
    // Sessiya quvurini UI dan oldin ochadi; sessiya almashguncha ochiq turadi.
    IUiSession Open(Session session, PipeStudentUi ui);
}

internal interface IUiSession : IDisposable
{
    IChildProcess Launch();
}

internal sealed record StudentServiceOptions
{
    public TimeSpan Tick { get; init; } = TimeSpan.FromMilliseconds(500);
    public TimeSpan LegacyCheck { get; init; } = TimeSpan.FromSeconds(60);
    // UI ishga tushgandan yoki uzilgandan keyin shuncha vaqt ulanmasa, u o'ldirilib qayta ochiladi va `UiDown` ko'rsatiladi.
    // 15 s: self-contained WinForms UI ning logon paytidagi sovuq starti (bir necha soniya) va quvurning 10 s hello
    // timeoutidan uzunroq (osilgan ulanishni avval server uzadi), lekin o'qituvchiga ko'rinadigan uzilishni qisqa tutadi.
    public TimeSpan UiConnectTimeout { get; init; } = TimeSpan.FromSeconds(15);
}

// `NetSchoolStudent` (SYSTEM, Session 0): qurilmaning yagona imzolovchisi. Agent (heartbeat, buyruqlar), UI supervisori va
// sessiya quvurini bog'laydi. Eski stek (Go helper yoki Electron) turganda yoki buni hali aniqlab bo'lmaganda hech narsa
// qilmaydi: agent yo'q (kalit bilan imzo yo'q), UI ochilmaydi, bloklash yurmaydi. Undan o'tish `Cutover` da. Tekshiruv
// har 60 s da; stek qaytsa agent va UI to'xtatiladi.
// `createAgent` profil yo'q yoki ishonchsiz bo'lsa null qaytaradi: keyingi tekshiruvda qayta uriniladi, UI baribir ochiladi.
internal sealed class StudentService : BackgroundService
{
    private readonly ILegacyStack _legacy;
    private readonly ISessionHost _host;
    private readonly Func<IStudentUi, (Agent Agent, IDisposable Owned)?> _createAgent;
    private readonly IClock _clock;
    private readonly ILogger _log;
    // Ekran yozuvi saqlash muddati tozalagichi (eski Companion arxivlarini ham qamraydi): faqat eski stek yo'q bo'lganda ishlaydi va profil
    // (agent) holatiga bog'liq emas. Papkalar tayyorlanmasa null: yozuvsiz davom etadi.
    private readonly Func<IDisposable?>? _startMaintenance;
    private IDisposable? _maintenance;
    // Kuchli bloklash (lock-state, guard, reyestr siyosati): faqat eski stek yo'q bo'lganda yuradi.
    private readonly HelperHost? _helper;
    private readonly WallpaperImages? _images;
    // Kengaytma quvuri: faqat "eski stek yo'q" bo'lganda ochiq (aks holda u nom Go helper yoki Companion'niki).
    private readonly IWebPipe? _web;
    // Go helper'dan o'tish: tugaguncha har tekshiruvda bir qadam.
    private readonly Cutover? _cutover;
    private bool _cutoverDone;
    private readonly PipeStudentUi _ui = new();
    private IUiSession? _uiSession;
    private (Agent Agent, IDisposable Owned)? _agent;
    // Quvur oqimidan (yordam tugmasi) o'qiladi.
    private volatile Agent? _helpTarget;
    // Oxirgi muvaffaqiyatli javob; null: hali javob yo'q (hech narsa ishga tushmaydi).
    private bool? _legacyPresent;
    private long _nextLegacyCheck = long.MinValue;
    // Watchdog: oxirgi marta UI ulangan yoki yangi UI ochilgan vaqt; `UiDown`: oxirgi marta UI kerak emas yoki ulangan vaqt.
    private IChildProcess? _watched;
    private long _uiOkMs;
    private long _uiSeenMs = long.MinValue;

    public StudentService(ILegacyStack legacy, ISessionHost host, Func<IStudentUi, (Agent Agent, IDisposable Owned)?> createAgent, IClock clock,
        StudentServiceOptions? options = null, ILogger? log = null, Func<IDisposable?>? startMaintenance = null, HelperHost? helper = null, WallpaperImages? images = null,
        IWebPipe? web = null, Cutover? cutover = null)
    {
        (_legacy, _host, _createAgent, _clock, _startMaintenance, _helper, _images) = (legacy, host, createAgent, clock, startMaintenance, helper, images);
        (_web, _cutover) = (web, cutover);
        Options = options ?? new StudentServiceOptions();
        _log = log ?? NullLogger.Instance;
        Supervisor = new Supervisor(StartUi, clock);
        _ui.Help = OnHelp;
    }

    public StudentServiceOptions Options { get; }
    public Supervisor Supervisor { get; }
    // Sessiyada foydalanuvchi bor, lekin UI `UiConnectTimeout` dan beri ulanmagan.
    public bool UiDown { get; private set; }
    internal bool UiConnected => _ui.Connected;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Bir xil xato har 0,5 s da jurnalga yozilmasin.
        string? lastError = null;
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    await TickAsync();
                    lastError = null;
                }
                catch (Exception e)
                {
                    if (e.Message != lastError) _log.LogError(e, "Xizmat sikli xatosi");
                    lastError = e.Message;
                }
                try { await Task.Delay(Options.Tick, stoppingToken); }
                catch (OperationCanceledException) { }
            }
        }
        finally
        {
            await ShutdownAsync();
        }
    }

    // Bitta qadam: eski stek tekshiruvi (muddati kelgan bo'lsa), agent, konsol sessiyasi, UI supervisori.
    internal async Task TickAsync()
    {
        var now = _clock.MonotonicMs;
        if (now >= _nextLegacyCheck)
        {
            _nextLegacyCheck = now + (long)Options.LegacyCheck.TotalMilliseconds;
            var moving = false;
            if (_cutover != null && !_cutoverDone)
            {
                var state = await _cutover.StepAsync();
                _cutoverDone = state == CutoverState.Done;
                // O'tish davom etmoqda (Go helper to'xtayapti yoki qoldiqlar tozalanmagan): eski stek tekshirilmaydi va
                // hech narsa boshlanmaydi. Aks holda qayd o'chgan zahoti bloklash yurib, tozalash uning qiymatlarini o'chirardi.
                if (moving = state == CutoverState.Waiting) _nextLegacyCheck = now + 5_000;
            }
            if (!moving)
            {
                var present = _legacy.Present();
                var registered = present == true ? _legacy.HelperRegistered() : false;
                if (present is { } found && registered is { } helper)
                {
                    if (found != _legacyPresent)
                        _log.LogWarning(found ? "Eski stek (NetSchoolHelper yoki Electron) topildi: xizmat kutadi" : "Eski stek yo'q: agent va UI ishga tushadi");
                    _legacyPresent = found;
                    if (found) _helper?.Suspend(helper);
                }
                // So'rov xato berdi: oxirgi javob qoladi, hech narsa to'xtatilmaydi. Javob hali bo'lmasa hech narsa boshlanmaydi
                // (Go helper turgan bo'lishi mumkin) va har qadamda qayta so'raladi; saqlangan qulf javobdan keyin tiklanadi.
                else if (_legacyPresent == null) _nextLegacyCheck = now;
                var absent = _legacyPresent == false;
                // Saqlash muddati tozalagichi agentdan oldin va undan mustaqil: profil buzilgan bo'lsa ham ishlaydi, eski stek turganda esa yo'q
                // (eski Companion o'z spool'ini o'zi yuboradi, xizmat uni olib qo'ymaydi). Papkalar tayyorlanmasa har tekshiruvda qayta uriniladi.
                if (absent) _maintenance ??= StartMaintenance();
                if (absent && _agent == null)
                {
                    _agent = _createAgent(_ui);
                    _agent?.Agent.Start();
                    _agent?.Agent.ReportUi(UiDown);
                    _helpTarget = _agent?.Agent;
                }
            }
        }
        if (_legacyPresent != false)
        {
            if (_legacyPresent == true) await ShutdownAsync();
            return;
        }
        // Oxirgi ma'lum sessiya: sessiyani o'qish yoki UI yo'li yiqilsa ham lock muddati ishlashi kerak.
        var session = Supervisor.Session;
        try
        {
            session = _host.Active();
            if (session != Supervisor.Session)
            {
                Supervisor.Move(session);
                _uiSession?.Dispose();
                _uiSession = null;
            }
            var before = Supervisor.LastError;
            Supervisor.Step();
            if (Supervisor.LastError is { } error && error != before) _log.LogWarning("O'quvchi oynasi: {Error}", error.Message);
            Watch(_clock.MonotonicMs);
        }
        finally
        {
            _web?.Move(session);
            _helper?.Step(session, session != null && session == Supervisor.Session && Supervisor.State == SupervisorState.Running && !UiDown);
            // Oboi: rasm fonda yuklanadi, qo'riqchi esa UI jarayonida (oboi foydalanuvchi sessiyasiga tegishli).
            if (_helper?.Wallpaper is { } wallpaper)
            {
                _images?.Ensure(wallpaper.Image);
                _ui.Wallpaper(wallpaper);
            }
        }
    }

    // Jarayon tirik, lekin xizmatga ulanmagan (osilgan, quvurni topa olmagan yoki uzilgan) UI ham qayta ochiladi.
    private void Watch(long now)
    {
        var timeout = (long)Options.UiConnectTimeout.TotalMilliseconds;
        var connected = _ui.Connected;
        if (connected || Supervisor.Child != _watched)
        {
            _watched = Supervisor.Child;
            _uiOkMs = now;
        }
        else if (Supervisor.State == SupervisorState.Running && now - _uiOkMs >= timeout)
        {
            _log.LogWarning("O'quvchi oynasi {Seconds} s ichida xizmatga ulanmadi: qayta ochiladi", (int)Options.UiConnectTimeout.TotalSeconds);
            Supervisor.Recycle();
            _watched = null;
        }
        if (connected || Supervisor.Session == null || _uiSeenMs == long.MinValue) _uiSeenMs = now;
        var down = now - _uiSeenMs >= timeout;
        if (down == UiDown) return;
        UiDown = down;
        _helpTarget?.ReportUi(down);
    }

    private IDisposable? StartMaintenance()
    {
        try { return _startMaintenance?.Invoke(); }
        catch (Exception e)
        {
            _log.LogWarning("Yozuv papkalari tayyorlanmadi, yozuv va tozalash ishlamaydi: {Error}", e.GetType().Name);
            return null;
        }
    }

    internal async Task ShutdownAsync()
    {
        // Avval bloklash bo'shatiladi: agentning to'xtashi cho'zilsa ham o'quvchi qulfli qolmaydi.
        // Helper faqat oxirgi javob "eski stek yo'q" (yoki javob yo'q) bo'lganda yuradi: so'rov xato bersa shu javob qoladi, siyosat qaytariladi.
        if (_helper is { Active: true }) _helper.Suspend(_legacy.HelperRegistered() == true);
        _web?.Move(null);
        _maintenance?.Dispose();
        _maintenance = null;
        if (_agent is { } running)
        {
            _agent = null;
            _helpTarget = null;
            await running.Agent.StopAsync();
            running.Owned.Dispose();
            // Agent yo'q: overlay ijarasini yangilovchi qolmadi, UI dagi lock bo'shatiladi.
            _ui.Release();
        }
        Supervisor.Move(null);
        _uiSession?.Dispose();
        _uiSession = null;
        UiDown = false;
        _uiSeenMs = long.MinValue;
    }

    // Quvur sessiya uchun bir marta, birinchi UI dan oldin ochiladi. Ochilmasa (nom egallangan) supervisor kutib qayta uradi.
    private IChildProcess StartUi()
    {
        var session = Supervisor.Session ?? throw new InvalidOperationException("sessiya yo'q");
        _uiSession ??= _host.Open(session, _ui);
        return _uiSession.Launch();
    }

    private Task OnHelp(HelpAction action) =>
        _helpTarget is not { } agent ? Task.CompletedTask
        : action == HelpAction.Raise ? agent.RaiseHelpAsync()
        : agent.WithdrawHelpAsync();
}
