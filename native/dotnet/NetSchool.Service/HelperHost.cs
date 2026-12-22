using System.IO.Pipes;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Kuchli bloklashning xizmatdagi egasi: holat sikli (`HelperLoop`), guard quvuri va SYSTEM guard jarayoni. Eski stek turganda to'xtaydi:
// klaviatura guard'i, process guard va Ctrl+Alt+Del ham shu bilan birga.
// `Step` va `Suspend` faqat xizmat siklidan (bitta oqim); `HardLock` va `Enforcement` agent oqimidan ham o'qiladi.
internal sealed class HelperHost(IPolicy policy, Func<CadGuard> createCad, Func<IKeyboardGuard, HelperLoop> createLoop, Func<bool> dirReady, IPeerIdentity peers,
    Func<NamedPipeServerStream> createPipe, Func<uint, IChildProcess> startGuard, IClock clock, Action<string>? log = null, Action? handedOver = null)
{
    private volatile HelperLoop? _loop;
    private Supervisor? _guard;
    private CancellationTokenSource? _stop;
    private Task? _pipe;
    private string? _error, _cadError, _handOverError;

    public bool Active => _loop != null;
    public HardLockFacts HardLock => _loop?.HardLock ?? new HardLockFacts(false, "hook_unavailable");
    public Enforcement Enforcement => _loop?.Enforcement ?? Enforcement.Soft;
    // Faqat xizmat siklidan; siyosat olinmaguncha null.
    public WallpaperState? Wallpaper => _loop?.Wallpaper;

    public void Step(Session? session, bool companionRunning, bool osAllowed = true)
    {
        var loop = _loop ?? Activate();
        _guard!.Move(session);
        var before = _guard.LastError;
        _guard.Step();
        if (_guard.LastError is { } error && error != before) log?.Invoke($"guard: {error.Message}");
        loop.Step(session is null ? null : (session.Id, session.UserSid), companionRunning, osAllowed);
    }

    // Eski stek topildi yoki xizmat to'xtayapti. `handOver`: Go helper qaydi bor, uning jurnallari va lock.json'iga tegilmaydi.
    // Aks holda siyosat va Keyboard Filter qaytariladi (helper ishlamayotgan bo'lsa qoldig'i ham).
    public void Suspend(bool handOver)
    {
        // Go helper brauzer siyosatini o'zi yozadi: bizning jurnal eskiradi.
        if (handOver && handedOver != null) Leftover(ref _handOverError, "brauzer jurnali", handedOver);
        if (_loop is { } loop)
        {
            _loop = null;
            loop.Stop(restore: !handOver);
            _guard!.Move(null);
            _stop!.Cancel();
            // Quvur nomi Go helper yoki keyingi ishga tushish uchun bo'shasin.
            _pipe!.Wait(TimeSpan.FromSeconds(2));
            return;
        }
        if (handOver || !dirReady()) return;
        Leftover(ref _error, "siyosatni tiklash", () =>
        {
            if (policy.Pending) policy.Restore();
        });
        // Qulagan xizmatdan qolgan Keyboard Filter (cad-journal.json bo'lmasa hech narsa qilinmaydi).
        // shortcut: sinxron (ko'pi bilan 30 s): eski stek turganda siklda boshqa ish yo'q.
        Leftover(ref _cadError, "Ctrl+Alt+Del qaytarish", () =>
        {
            var cad = createCad();
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            cad.RetryAsync(limit.Token).GetAwaiter().GetResult();
            if (cad.State == CadGuard.Failed) throw new IOException(cad.Reason);
        });
    }

    private void Leftover(ref string? last, string what, Action restore)
    {
        try
        {
            restore();
            last = null;
        }
        catch (Exception e)
        {
            if (e.Message != last) log?.Invoke($"{what}: {e.Message}");
            last = e.Message;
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
