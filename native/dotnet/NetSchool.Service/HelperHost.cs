using System.IO.Pipes;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Kuchli bloklashning xizmatdagi egasi: holat sikli (`HelperLoop`), guard quvuri va SYSTEM guard jarayoni. Eski stek turganda to'xtaydi.
// `Step` va `Suspend` faqat xizmat siklidan (bitta oqim); `HardLock` va `Enforcement` agent oqimidan ham o'qiladi.
internal sealed class HelperHost(IPolicy policy, Func<IKeyboardGuard, HelperLoop> createLoop, Func<bool> dirReady, IPeerIdentity peers,
    Func<NamedPipeServerStream> createPipe, Func<uint, IChildProcess> startGuard, IClock clock, Action<string>? log = null)
{
    private volatile HelperLoop? _loop;
    private Supervisor? _guard;
    private CancellationTokenSource? _stop;
    private Task? _pipe;
    private string? _error;

    public bool Active => _loop != null;
    public HardLockFacts HardLock => _loop?.HardLock ?? new HardLockFacts(false, "hook_unavailable");
    public Enforcement Enforcement => _loop?.Enforcement ?? Enforcement.Soft;

    public void Step(Session? session, bool companionRunning)
    {
        var loop = _loop ?? Activate();
        _guard!.Move(session);
        var before = _guard.LastError;
        _guard.Step();
        if (_guard.LastError is { } error && error != before) log?.Invoke($"guard: {error.Message}");
        loop.Step(session is null ? null : (session.Id, session.UserSid), companionRunning);
    }

    // Eski stek topildi yoki xizmat to'xtayapti. `handOver`: Go helper qaydi bor, uning jurnali va lock.json'iga tegilmaydi.
    // Aks holda siyosat qaytariladi (helper ishlamayotgan bo'lsa qoldig'i ham).
    public void Suspend(bool handOver)
    {
        if (_loop is { } loop)
        {
            _loop = null;
            loop.Stop(restorePolicy: !handOver);
            _guard!.Move(null);
            _stop!.Cancel();
            // Quvur nomi Go helper yoki keyingi ishga tushish uchun bo'shasin.
            _pipe!.Wait(TimeSpan.FromSeconds(2));
            return;
        }
        if (handOver || !dirReady() || !policy.Pending) return;
        try
        {
            policy.Restore();
            _error = null;
        }
        catch (Exception e)
        {
            if (e.Message != _error) log?.Invoke($"siyosatni tiklash: {e.Message}");
            _error = e.Message;
        }
    }

    // Har yoqilishda yangi holat (lock.json'dan), xuddi xizmat qayta ishga tushgandek.
    private HelperLoop Activate()
    {
        var link = new GuardLink(peers, log);
        var loop = createLoop(link);
        loop.Start();
        var stop = _stop = new CancellationTokenSource();
        _pipe = Task.Run(() => link.RunAsync(createPipe, stop.Token));
        _guard = new Supervisor(() => startGuard(_guard!.Session!.Id), clock);
        return _loop = loop;
    }
}
