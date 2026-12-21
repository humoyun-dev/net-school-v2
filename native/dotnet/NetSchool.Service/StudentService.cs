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
}

// `NetSchoolStudent` (SYSTEM, Session 0): qurilmaning yagona imzolovchisi. Agent (heartbeat, buyruqlar), UI supervisori va
// sessiya quvurini bog'laydi. Eski stek (Go helper yoki Electron) turganda hech narsa qilmaydi: agent yo'q (kalit bilan
// imzo yo'q), UI ochilmaydi. Tekshiruv har 60 s da; stek qaytsa agent va UI to'xtatiladi.
// `createAgent` profil yo'q yoki ishonchsiz bo'lsa null qaytaradi: keyingi tekshiruvda qayta uriniladi, UI baribir ochiladi.
internal sealed class StudentService : BackgroundService
{
    private readonly ILegacyStack _legacy;
    private readonly ISessionHost _host;
    private readonly Func<IStudentUi, (Agent Agent, IDisposable Owned)?> _createAgent;
    private readonly IClock _clock;
    private readonly ILogger _log;
    private readonly PipeStudentUi _ui = new();
    private IUiSession? _uiSession;
    private (Agent Agent, IDisposable Owned)? _agent;
    // Quvur oqimidan (yordam tugmasi) o'qiladi.
    private volatile Agent? _helpTarget;
    private bool? _legacyPresent;
    private long _nextLegacyCheck = long.MinValue;

    public StudentService(ILegacyStack legacy, ISessionHost host, Func<IStudentUi, (Agent Agent, IDisposable Owned)?> createAgent, IClock clock,
        StudentServiceOptions? options = null, ILogger? log = null)
    {
        (_legacy, _host, _createAgent, _clock) = (legacy, host, createAgent, clock);
        Options = options ?? new StudentServiceOptions();
        _log = log ?? NullLogger.Instance;
        Supervisor = new Supervisor(StartUi, clock);
        _ui.Help = OnHelp;
    }

    public StudentServiceOptions Options { get; }
    public Supervisor Supervisor { get; }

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
            var present = _legacy.Present();
            if (present != _legacyPresent)
                _log.LogWarning(present ? "Eski stek (NetSchoolHelper yoki Electron) topildi: xizmat kutadi" : "Eski stek yo'q: agent va UI ishga tushadi");
            _legacyPresent = present;
            if (!present && _agent == null)
            {
                _agent = _createAgent(_ui);
                _agent?.Agent.Start();
                _helpTarget = _agent?.Agent;
            }
        }
        if (_legacyPresent != false)
        {
            await ShutdownAsync();
            return;
        }
        var session = _host.Active();
        if (session != Supervisor.Session)
        {
            Supervisor.Move(session);
            _uiSession?.Dispose();
            _uiSession = null;
        }
        var before = Supervisor.LastError;
        Supervisor.Step();
        if (Supervisor.LastError is { } error && error != before) _log.LogWarning("O'quvchi oynasi: {Error}", error.Message);
    }

    internal async Task ShutdownAsync()
    {
        if (_agent is { } running)
        {
            _agent = null;
            _helpTarget = null;
            await running.Agent.StopAsync();
            running.Owned.Dispose();
        }
        Supervisor.Move(null);
        _uiSession?.Dispose();
        _uiSession = null;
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
