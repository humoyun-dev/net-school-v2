using NetSchool.Device;

namespace NetSchool.Service;

// Supervisor kuzatadigan bola jarayon. Dastak ochiq turgani uchun PID boshqa jarayonga berilmaydi.
internal interface IChildProcess : IDisposable
{
    int Id { get; }
    bool HasExited { get; }
    int ExitCode { get; }
    void Kill();
}

internal enum SupervisorState { Stopped, Starting, Running, Backoff }

internal sealed class ChildExitedException(int code) : Exception($"jarayon {code} kodi bilan tugadi");

// O'quvchi oynasini (UI) tirik ushlaydi (Go `supervise`). Jarayon 5 s dan kam yashasa ("ishga tushishda yiqilish") kutish
// 1, 2, 4 … 30 s gacha oshadi, aks holda 1 s: o'ldirilgan UI ≤ 3 s da qaytadi. Ishga tushmay qolish ham tez yiqilish.
// Faqat xizmat sikli chaqiradi (bitta oqim). `Move` konsol sessiyasi almashganda eski jarayonni o'ldiradi va kutishsiz
// yangi sessiyada ochadi; `Move(null)` to'xtatadi.
internal sealed class Supervisor(Func<IChildProcess> start, IClock clock)
{
    public const long MinBackoffMs = 1_000;
    public const long MaxBackoffMs = 30_000;
    public const long StartupCrashWindowMs = 5_000;

    public SupervisorState State { get; private set; } = SupervisorState.Stopped;
    public Session? Session { get; private set; }
    public IChildProcess? Child { get; private set; }
    public Exception? LastError { get; private set; }
    // `Backoff` holatida keyingi urinish vaqti (monoton ms).
    public long RetryAtMs { get; private set; }

    private long _delayMs = MinBackoffMs;
    private long _startedAtMs;

    public void Step()
    {
        var now = clock.MonotonicMs;
        switch (State)
        {
            case SupervisorState.Running when Child is { HasExited: true } child:
                if (child.ExitCode != 0) LastError = new ChildExitedException(child.ExitCode);
                Release();
                // Ishga tushib olgan (≥ 5 s yashagan) jarayonni o'quvchi o'ldirgan bo'lishi mumkin: darhol (1 s) qaytadi.
                if (now - _startedAtMs >= StartupCrashWindowMs) _delayMs = MinBackoffMs;
                Wait(now);
                break;
            case SupervisorState.Backoff when now >= RetryAtMs:
            case SupervisorState.Starting:
                Launch(now);
                break;
        }
    }

    public void Move(Session? session)
    {
        if (session == Session && State != SupervisorState.Stopped) return;
        Kill();
        Session = session;
        _delayMs = MinBackoffMs;
        State = session == null ? SupervisorState.Stopped : SupervisorState.Starting;
    }

    private void Launch(long now)
    {
        _startedAtMs = now;
        try
        {
            Child = start() ?? throw new InvalidOperationException("UI jarayoni yaratilmadi (null)");
            State = SupervisorState.Running;
        }
        catch (Exception e)
        {
            LastError = e;
            Wait(now);
        }
    }

    private void Wait(long now)
    {
        State = SupervisorState.Backoff;
        RetryAtMs = now + _delayMs;
        _delayMs = Math.Min(_delayMs * 2, MaxBackoffMs);
    }

    // Tirik, lekin xizmatga ulanmagan UI: tez yiqilish kabi o'ldiriladi, kutish ikki baravar oshadi (doim ulanmaydigan buzilgan
    // UI 30 s dan tez aylanmasin).
    public void Recycle()
    {
        if (State != SupervisorState.Running) return;
        Kill();
        Wait(clock.MonotonicMs);
    }

    // Kill xatosida ham dastak yopiladi: Job yopilishi jarayonni baribir o'ldiradi.
    private void Kill()
    {
        if (Child == null) return;
        try { Child.Kill(); }
        catch (Exception e) { LastError = e; }
        Release();
    }

    private void Release()
    {
        Child?.Dispose();
        Child = null;
    }
}
